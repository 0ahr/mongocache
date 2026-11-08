'use strict';

/**
 * engine/generations.js
 *
 * Per-collection generation counters.
 *
 * A "generation" is a monotonically increasing integer for each collection.
 * It is incremented every time a write (or schema-mutating operation) evicts
 * that collection's cache entries.
 *
 * A read records the generation when it starts its database query. When the
 * query finishes it checks whether the generation is still the same. If a
 * write happened during the query, the generation will have changed, and the
 * stale result is discarded rather than stored.
 *
 * This prevents the classic read-write race:
 *   1. Reader queries DB, gets old value.
 *   2. Writer updates DB, evicts cache.
 *   3. Reader tries to cache old value.
 *   → generation mismatch → old value is dropped.
 */

class Generations {
  constructor() {
    /** @type {Map<string, number>} */
    this._gen = new Map();
  }

  /**
   * Returns the current generation for a collection.
   * Returns 0 for collections that have never been written.
   *
   * @param {string} key - "<db>.<collection>"
   * @returns {number}
   */
  get(key) {
    return this._gen.get(key) ?? 0;
  }

  /**
   * Increments the generation for a collection and returns the new value.
   *
   * @param {string} key - "<db>.<collection>"
   * @returns {number}
   */
  increment(key) {
    const next = (this._gen.get(key) ?? 0) + 1;
    this._gen.set(key, next);
    return next;
  }

  /**
   * Resets the generation counter for a collection (used in tests).
   *
   * @param {string} key
   */
  reset(key) {
    this._gen.delete(key);
  }

  /**
   * Resets all counters.
   */
  clear() {
    this._gen.clear();
  }
}

module.exports = { Generations };
