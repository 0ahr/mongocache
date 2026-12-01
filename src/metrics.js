'use strict';

/**
 * src/metrics.js
 *
 * Lightweight, in-process observability metrics: counters, eviction breakdown,
 * latency percentiles (p50, p95, p99), and per-collection hit/miss tracking.
 */

class Metrics {
  constructor() {
    this._hits = 0;
    this._misses = 0;
    this._bypasses = 0;
    this._errors = 0;
    this._inflight = 0;
    this._evictions = { write: 0, ttl: 0, lru: 0, memory: 0, generation: 0 };
    this._byCollection = new Map(); // collectionName -> { hits, misses }

    this._maxSamples = 1_000;
    this._hitLatencies = new Float64Array(this._maxSamples);
    this._hitLatCount = 0;
    this._hitLatIdx = 0;
    this._missLatencies = new Float64Array(this._maxSamples);
    this._missLatCount = 0;
    this._missLatIdx = 0;
  }

  // ── counters ──────────────────────────────────────────────────────────────

  hit(collection) {
    this._hits++;
    this._bumpCollection(collection, 'hits');
  }

  miss(collection) {
    this._misses++;
    this._bumpCollection(collection, 'misses');
  }

  bypass() {
    this._bypasses++;
  }

  error() {
    this._errors++;
  }

  inflight() {
    this._inflight++;
  }

  evict(cause) {
    if (cause in this._evictions) {
      this._evictions[cause]++;
    } else {
      this._evictions[cause] = (this._evictions[cause] || 0) + 1;
    }
  }

  // ── latency timer ─────────────────────────────────────────────────────────

  /**
   * Starts a high-resolution timer. Call timer.end('hit' | 'miss') when done.
   *
   * @returns {{ end: (kind: 'hit' | 'miss') => void }}
   */
  startTimer() {
    const start = performance.now();
    return {
      end: (kind) => {
        const ms = performance.now() - start;
        if (kind === 'hit') {
          this._hitLatencies[this._hitLatIdx] = ms;
          this._hitLatIdx = (this._hitLatIdx + 1) % this._maxSamples;
          if (this._hitLatCount < this._maxSamples) this._hitLatCount++;
        } else if (kind === 'miss') {
          this._missLatencies[this._missLatIdx] = ms;
          this._missLatIdx = (this._missLatIdx + 1) % this._maxSamples;
          if (this._missLatCount < this._maxSamples) this._missLatCount++;
        }
      },
    };
  }

  // ── snapshot & reset ──────────────────────────────────────────────────────

  /**
   * Returns a snapshot object conforming to the mongocache metrics schema.
   *
   * @param {{ entryCount?: number, estimatedMemoryBytes?: number }} storeInfo
   * @returns {object}
   */
  snapshot(storeInfo = {}) {
    const total = this._hits + this._misses;
    const hitRate = total > 0 ? round(this._hits / total) : null;

    return {
      hits: this._hits,
      misses: this._misses,
      bypasses: this._bypasses,
      errors: this._errors,
      hitRate,
      evictions: { ...this._evictions },
      inflightDeduplications: this._inflight,
      latency: {
        hit: computeStats(this._hitLatencies, this._hitLatCount),
        miss: computeStats(this._missLatencies, this._missLatCount),
      },
      byCollection: Object.fromEntries(
        Array.from(this._byCollection.entries()).map(([k, v]) => [k, { ...v }])
      ),
      store: {
        entryCount: storeInfo.entryCount ?? 0,
        estimatedMemoryBytes: storeInfo.estimatedMemoryBytes ?? 0,
      },
    };
  }

  reset() {
    this._hits = 0;
    this._misses = 0;
    this._bypasses = 0;
    this._errors = 0;
    this._inflight = 0;
    this._evictions = { write: 0, ttl: 0, lru: 0, memory: 0, generation: 0 };
    this._byCollection.clear();
    this._hitLatCount = 0;
    this._hitLatIdx = 0;
    this._missLatCount = 0;
    this._missLatIdx = 0;
  }

  // ── private ───────────────────────────────────────────────────────────────

  _bumpCollection(collection, field) {
    if (!collection) return;
    let entry = this._byCollection.get(collection);
    if (!entry) {
      entry = { hits: 0, misses: 0 };
      this._byCollection.set(collection, entry);
    }
    entry[field]++;
  }
}

function computeStats(buf, count) {
  if (!count) {
    return { count: 0, mean: null, p50: null, p95: null, p99: null };
  }
  const sorted = buf.subarray(0, count).slice().sort();
  let sum = 0;
  for (let i = 0; i < count; i++) sum += sorted[i];
  const mean = sum / count;

  return {
    count,
    mean: round(mean),
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    p99: round(percentile(sorted, 0.99)),
  };
}

function percentile(sorted, p) {
  const idx = Math.floor(sorted.length * p);
  return sorted[Math.min(idx, sorted.length - 1)];
}

function round(n) {
  return Math.round(n * 1000) / 1000;
}

module.exports = { Metrics };
