'use strict';

/**
 * src/engine/generations.js
 *
 * Per-collection generation counters for race protection.
 *
 * Prevents write-during-read race conditions:
 *   1. Reader records generation G before querying MongoDB.
 *   2. If a write intervenes, the generation is incremented to G + 1 and the cache is evicted.
 *   3. When the read completes, it verifies that the generation is still G.
 *   4. If a write intervened, the stale read result is discarded.
 */

class Generations {
  constructor() {
    /** @type {Map<string, number>} */
    this._gen = new Map();
  }

  /**
   * Returns current generation number for a collection (defaults to 0).
   *
   * @param {string} key - "<db>.<collection>"
   * @returns {number}
   */
  get(key) {
    return this._gen.get(key) ?? 0;
  }

  /**
   * Increments generation for a collection and returns the new value.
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
   * Increments generations for all collections belonging to a database.
   *
   * @param {string} dbName
   */
  incrementDatabase(dbName) {
    const prefix = `${dbName}.`;
    for (const key of Array.from(this._gen.keys())) {
      if (key.startsWith(prefix)) {
        this.increment(key);
      }
    }
  }

  /**
   * Resets generation for a specific collection key.
   *
   * @param {string} key
   */
  reset(key) {
    this._gen.delete(key);
  }

  /**
   * Clears all generation counters.
   */
  clear() {
    this._gen.clear();
  }
}

module.exports = { Generations };
