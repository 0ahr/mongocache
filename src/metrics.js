'use strict';

/**
 * metrics.js
 *
 * Lightweight counters and timings for cache observability.
 * All metrics are in-process only. They are reset when the process restarts.
 *
 * Usage:
 *   const m = new Metrics();
 *   m.hit('users', 'findOne');
 *   m.miss('users', 'find');
 *   const timer = m.startTimer();
 *   // ... work ...
 *   timer.end('users', 'findOne', 'hit');
 *   console.log(m.snapshot());
 */

class Metrics {
  constructor() {
    this._hits = 0;
    this._misses = 0;
    this._bypasses = 0;
    this._evictions = { write: 0, ttl: 0, lru: 0, memory: 0, generation: 0 };
    this._inflight = 0;      // deduplications that reused an in-flight promise
    this._errors = 0;

    // per-collection breakdown
    this._byCollection = new Map(); // collectionName -> { hits, misses }

    // latency samples (ms) – keep the last 1 000 for percentile calculations
    this._hitLatencies = [];
    this._missLatencies = [];
    this._maxSamples = 1_000;
  }

  // ── counters ─────────────────────────────────────────────────────────────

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

  evict(cause) {
    if (cause in this._evictions) {
      this._evictions[cause]++;
    } else {
      this._evictions[cause] = (this._evictions[cause] || 0) + 1;
    }
  }

  inflight() {
    this._inflight++;
  }

  error() {
    this._errors++;
  }

  // ── timings ───────────────────────────────────────────────────────────────

  /**
   * Returns a timer object. Call timer.end(kind) when the operation completes.
   * kind is 'hit' or 'miss'.
   *
   * @returns {{ end: (kind: string) => void }}
   */
  startTimer() {
    const start = performance.now();
    return {
      end: (kind) => {
        const ms = performance.now() - start;
        if (kind === 'hit') {
          this._pushSample(this._hitLatencies, ms);
        } else if (kind === 'miss') {
          this._pushSample(this._missLatencies, ms);
        }
      },
    };
  }

  // ── snapshot ──────────────────────────────────────────────────────────────

  /**
   * Returns a plain object with all current metrics.
   *
   * @param {{ entryCount?: number, estimatedMemoryBytes?: number }} storeInfo
   * @returns {object}
   */
  snapshot(storeInfo = {}) {
    const hitRate =
      this._hits + this._misses > 0
        ? this._hits / (this._hits + this._misses)
        : null;

    return {
      hits: this._hits,
      misses: this._misses,
      bypasses: this._bypasses,
      errors: this._errors,
      hitRate,
      evictions: { ...this._evictions },
      inflightDeduplications: this._inflight,
      latency: {
        hit: computeStats(this._hitLatencies),
        miss: computeStats(this._missLatencies),
      },
      byCollection: Object.fromEntries(
        [...this._byCollection.entries()].map(([k, v]) => [k, { ...v }])
      ),
      store: {
        entryCount: storeInfo.entryCount ?? null,
        estimatedMemoryBytes: storeInfo.estimatedMemoryBytes ?? null,
      },
    };
  }

  reset() {
    this._hits = 0;
    this._misses = 0;
    this._bypasses = 0;
    this._evictions = { write: 0, ttl: 0, lru: 0, memory: 0, generation: 0 };
    this._inflight = 0;
    this._errors = 0;
    this._byCollection.clear();
    this._hitLatencies = [];
    this._missLatencies = [];
  }

  // ── private ───────────────────────────────────────────────────────────────

  _bumpCollection(collection, field) {
    if (!collection) return;
    if (!this._byCollection.has(collection)) {
      this._byCollection.set(collection, { hits: 0, misses: 0 });
    }
    this._byCollection.get(collection)[field]++;
  }

  _pushSample(arr, ms) {
    arr.push(ms);
    if (arr.length > this._maxSamples) arr.shift();
  }
}

function computeStats(samples) {
  if (!samples.length) return { count: 0, mean: null, p50: null, p95: null, p99: null };
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = sorted.reduce((s, v) => s + v, 0) / sorted.length;
  return {
    count: sorted.length,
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
