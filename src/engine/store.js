'use strict';

/**
 * src/engine/store.js
 *
 * High-performance in-process LRU cache with TTL, memory accounting, and an
 * inverted collection index for O(K) write evictions instead of O(N) full scans.
 *
 * Design:
 *   - LRU Store: Map<key, entry> maintains access order in JavaScript V8 engine.
 *   - Inverted Collection Index: Map<collKey, Set<key>> allows instant O(K) eviction
 *     of only the keys belonging to an affected collection when writes occur.
 *   - Dual eviction triggers: maxEntries limit and maxMemoryBytes limit.
 *   - Lazy TTL expiration on get().
 */

const SIZE_OVERHEAD_PER_ENTRY = 128; // Estimated Map and entry object overhead in bytes

class Store {
  /**
   * @param {object} opts
   * @param {number} opts.maxEntries      - maximum number of entries
   * @param {number} opts.maxMemoryBytes  - memory budget in bytes
   * @param {object|null} opts.metrics   - optional Metrics instance
   */
  constructor({ maxEntries, maxMemoryBytes, metrics = null }) {
    this._maxEntries = maxEntries;
    this._maxMemoryBytes = maxMemoryBytes;
    this._metrics = metrics;

    /** @type {Map<string, object>} */
    this._map = new Map();

    /** @type {Map<string, Set<string>>} Inverted index: collKey -> Set of keys */
    this._byCollection = new Map();

    this._estimatedBytes = 0;
  }

  // ── public accessors ──────────────────────────────────────────────────────

  /**
   * Returns the entry for `key` if it exists and has not expired.
   * Expired entries are removed lazily.
   * Moves the accessed entry to the most-recently-used position.
   *
   * @param {string} key
   * @returns {object|undefined}
   */
  get(key) {
    const entry = this._map.get(key);
    if (!entry) return undefined;

    if (Date.now() > entry.expiresAt) {
      this._remove(key, entry, 'ttl');
      return undefined;
    }

    // Refresh position to MRU (end of map)
    this._map.delete(key);
    this._map.set(key, entry);
    return entry;
  }

  /**
   * Stores an entry in the cache.
   *
   * @param {string} key
   * @param {*}      value
   * @param {object} opts
   * @param {number} opts.ttlMs
   * @param {string} opts.collection  - "<db>.<collection>"
   */
  set(key, value, { ttlMs, collection }) {
    // If key already exists, remove it first to keep size accounting accurate
    const existing = this._map.get(key);
    if (existing) {
      this._remove(key, existing, null);
    }

    const sizeBytes = estimateSize(value) + SIZE_OVERHEAD_PER_ENTRY;
    const entry = {
      value,
      expiresAt: Date.now() + ttlMs,
      collection,
      sizeBytes,
    };

    this._map.set(key, entry);
    this._estimatedBytes += sizeBytes;

    // Track in inverted collection index
    if (collection) {
      let set = this._byCollection.get(collection);
      if (!set) {
        set = new Set();
        this._byCollection.set(collection, set);
      }
      set.add(key);
    }

    this._enforceLimits();
  }

  /**
   * Removes all entries for a given collection in O(K) time.
   *
   * @param {string} collectionKey - "<db>.<collection>"
   * @param {string} [cause='write']
   * @returns {number} number of entries removed
   */
  evictCollection(collectionKey, cause = 'write') {
    const collKeys = this._byCollection.get(collectionKey);
    if (!collKeys || collKeys.size === 0) return 0;

    let count = 0;
    // Iterate over a copy because _remove mutates the Set
    const keys = Array.from(collKeys);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const entry = this._map.get(k);
      if (entry) {
        this._remove(k, entry, cause);
        count++;
      }
    }
    return count;
  }

  /**
   * Removes all entries for an entire database in O(K) time.
   *
   * @param {string} dbName
   * @param {string} [cause='write']
   * @returns {number} number of entries removed
   */
  evictDatabase(dbName, cause = 'write') {
    const prefix = `${dbName}.`;
    let count = 0;
    for (const collKey of Array.from(this._byCollection.keys())) {
      if (collKey.startsWith(prefix)) {
        count += this.evictCollection(collKey, cause);
      }
    }
    return count;
  }

  /**
   * Removes a single entry by key.
   *
   * @param {string} key
   * @param {string} [cause='write']
   */
  evictKey(key, cause = 'write') {
    const entry = this._map.get(key);
    if (entry) {
      this._remove(key, entry, cause);
    }
  }

  /**
   * Removes all entries and clears all indices.
   */
  clear() {
    this._map.clear();
    this._byCollection.clear();
    this._estimatedBytes = 0;
  }

  // ── statistics ────────────────────────────────────────────────────────────

  get entryCount() {
    return this._map.size;
  }

  get estimatedMemoryBytes() {
    return this._estimatedBytes;
  }

  // ── private helpers ───────────────────────────────────────────────────────

  _remove(key, entry, cause) {
    this._map.delete(key);
    this._estimatedBytes -= entry.sizeBytes;

    if (entry.collection) {
      const collKeys = this._byCollection.get(entry.collection);
      if (collKeys) {
        collKeys.delete(key);
        if (collKeys.size === 0) {
          this._byCollection.delete(entry.collection);
        }
      }
    }

    if (cause && this._metrics) {
      this._metrics.evict(cause);
    }
  }

  _enforceLimits() {
    // Evict least recently used (front of Map) when maxEntries exceeded
    while (this._map.size > this._maxEntries) {
      const oldestKey = this._map.keys().next().value;
      const oldestEntry = this._map.get(oldestKey);
      this._remove(oldestKey, oldestEntry, 'lru');
    }

    // Evict least recently used when maxMemoryBytes exceeded
    while (this._estimatedBytes > this._maxMemoryBytes && this._map.size > 0) {
      const oldestKey = this._map.keys().next().value;
      const oldestEntry = this._map.get(oldestKey);
      this._remove(oldestKey, oldestEntry, 'memory');
    }
  }
}

// ── Size estimation ─────────────────────────────────────────────────────────

/**
 * Estimates the memory footprint of a cached value in bytes.
 *
 * @param {*} val
 * @returns {number}
 */
function estimateSize(val) {
  if (val === null || val === undefined) return 8;

  const type = typeof val;
  if (type === 'boolean' || type === 'number') return 8;
  if (type === 'string') return val.length * 2 + 24;

  if (Buffer.isBuffer(val)) return val.byteLength + 32;

  if (Array.isArray(val)) {
    let size = 32;
    for (let i = 0; i < val.length; i++) {
      size += estimateSize(val[i]);
    }
    return size;
  }

  if (type === 'object') {
    if (val._bsontype) return 48;
    if (val instanceof Date) return 32;
    if (val instanceof RegExp) return 32 + val.source.length * 2;

    let size = 56;
    const keys = Object.keys(val);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      size += k.length * 2 + 8;
      size += estimateSize(val[k]);
    }
    return size;
  }

  return 32;
}

module.exports = { Store, estimateSize };
