'use strict';

/**
 * engine/store.js
 *
 * In-process LRU cache with TTL and memory accounting.
 *
 * Data structure:
 *   A Map (which preserves insertion order) is used as an LRU store.
 *   On every access the entry is moved to the end of the Map (delete + re-set).
 *   Eviction removes from the front of the Map (the least recently used).
 *
 * Each entry has the shape:
 *   {
 *     value,        // the cached result (already cloned before storage)
 *     expiresAt,    // Date.now() + ttlMs
 *     collection,   // "<db>.<collection>" for collection-level eviction
 *     sizeBytes,    // estimated size for memory accounting
 *   }
 *
 * Eviction causes tracked for metrics:
 *   'ttl'    – expired on access
 *   'lru'    – evicted because maxEntries was exceeded
 *   'memory' – evicted because maxMemoryMb was exceeded
 *   'write'  – explicit eviction triggered by a write operation
 */

const SIZE_OVERHEAD_PER_ENTRY = 128; // bytes of Map/object overhead estimate

class Store {
  /**
   * @param {object} opts
   * @param {number} opts.maxEntries      - maximum number of entries
   * @param {number} opts.maxMemoryBytes  - memory budget in bytes
   * @param {Metrics|null} opts.metrics   - optional Metrics instance
   */
  constructor({ maxEntries, maxMemoryBytes, metrics = null }) {
    this._maxEntries = maxEntries;
    this._maxMemoryBytes = maxMemoryBytes;
    this._metrics = metrics;

    /** @type {Map<string, object>} */
    this._map = new Map();
    this._estimatedBytes = 0;
  }

  // ── public read/write ────────────────────────────────────────────────────

  /**
   * Returns the entry for `key` if it exists and has not expired.
   * Expired entries are removed lazily.
   * On a hit the entry is moved to the end (most-recently-used).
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

    // Move to end (most recently used)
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
   * @param {number}  opts.ttlMs
   * @param {string}  opts.collection  - "<db>.<collection>"
   */
  set(key, value, { ttlMs, collection }) {
    // Remove existing entry first (to update size accounting correctly)
    if (this._map.has(key)) {
      const old = this._map.get(key);
      this._estimatedBytes -= old.sizeBytes;
      this._map.delete(key);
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

    this._enforceLimits();
  }

  /**
   * Removes all entries for a given collection key.
   *
   * @param {string} collectionKey - "<db>.<collection>"
   * @param {string} cause         - eviction cause for metrics
   * @returns {number} number of entries removed
   */
  evictCollection(collectionKey, cause = 'write') {
    let count = 0;
    for (const [key, entry] of this._map) {
      if (entry.collection === collectionKey) {
        this._remove(key, entry, cause);
        count++;
      }
    }
    return count;
  }

  /**
   * Removes a single entry by key.
   *
   * @param {string} key
   * @param {string} cause
   */
  evictKey(key, cause = 'write') {
    const entry = this._map.get(key);
    if (entry) this._remove(key, entry, cause);
  }

  /**
   * Removes all entries.
   */
  clear() {
    this._map.clear();
    this._estimatedBytes = 0;
  }

  // ── statistics ───────────────────────────────────────────────────────────

  get entryCount() {
    return this._map.size;
  }

  get estimatedMemoryBytes() {
    return this._estimatedBytes;
  }

  // ── private ───────────────────────────────────────────────────────────────

  _remove(key, entry, cause) {
    this._map.delete(key);
    this._estimatedBytes -= entry.sizeBytes;
    if (this._metrics) this._metrics.evict(cause);
  }

  _enforceLimits() {
    // Evict LRU entries until within entry limit
    while (this._map.size > this._maxEntries) {
      const [oldestKey, oldestEntry] = this._map.entries().next().value;
      this._remove(oldestKey, oldestEntry, 'lru');
    }

    // Evict LRU entries until within memory limit
    while (this._estimatedBytes > this._maxMemoryBytes && this._map.size > 0) {
      const [oldestKey, oldestEntry] = this._map.entries().next().value;
      this._remove(oldestKey, oldestEntry, 'memory');
    }
  }
}

// ── Size estimation ────────────────────────────────────────────────────────

/**
 * Estimates the heap size of a JSON-serializable value in bytes.
 * This is an approximation; not an exact measurement.
 *
 * Rules of thumb:
 *   - null/undefined/boolean: 8 bytes
 *   - number: 8 bytes
 *   - string: 2 * length bytes (UTF-16 internal representation in V8)
 *   - object: sum of key+value estimates + overhead
 *   - array: sum of element estimates + overhead
 *   - Buffer: byteLength
 *   - BSON types: 32 bytes estimate
 *
 * @param {*} val
 * @returns {number}
 */
function estimateSize(val) {
  if (val === null || val === undefined) return 8;

  const type = typeof val;
  if (type === 'boolean') return 8;
  if (type === 'number') return 8;
  if (type === 'string') return 2 * val.length + 24;

  if (Buffer.isBuffer(val)) return val.byteLength + 32;

  if (Array.isArray(val)) {
    let size = 32; // array overhead
    for (const item of val) size += estimateSize(item);
    return size;
  }

  if (type === 'object') {
    // BSON type heuristic
    if (typeof val._bsontype === 'string') return 48;
    if (val instanceof Date) return 32;
    if (val instanceof RegExp) return 32 + val.source.length * 2;

    let size = 56; // object overhead
    for (const key of Object.keys(val)) {
      size += 2 * key.length + 8; // key string + property slot
      size += estimateSize(val[key]);
    }
    return size;
  }

  return 32;
}

module.exports = { Store, estimateSize };
