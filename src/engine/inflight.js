'use strict';

/**
 * engine/inflight.js
 *
 * Stampede (thundering-herd) protection.
 *
 * When many requests miss on the same cache key simultaneously, only the
 * first one actually queries MongoDB. All subsequent requests await the
 * same Promise that the first request created.
 *
 * Rules:
 *   - If the query fails, every waiter gets the error, and the in-flight
 *     entry is removed so the next request retries.
 *   - In-flight entries never count as cache hits; they represent work in
 *     progress, not stored results.
 *   - After the query finishes (success or failure) the entry is deleted
 *     from the map before resolving/rejecting waiters.
 */

class InFlight {
  constructor() {
    /** @type {Map<string, Promise<any>>} */
    this._map = new Map();
  }

  /**
   * Returns whether a request for `key` is already in progress.
   *
   * @param {string} key
   * @returns {boolean}
   */
  has(key) {
    return this._map.has(key);
  }

  /**
   * Returns the in-flight Promise for `key`, or undefined.
   *
   * @param {string} key
   * @returns {Promise<any>|undefined}
   */
  get(key) {
    return this._map.get(key);
  }

  /**
   * Executes `queryFn` for `key`, deduplicating concurrent calls.
   *
   * If a request for `key` is already in progress, this method awaits the
   * existing promise instead of calling `queryFn` again.
   *
   * @param {string}            key      - cache key
   * @param {() => Promise<*>}  queryFn  - function that queries MongoDB
   * @param {Metrics}           metrics  - optional metrics object
   * @returns {Promise<*>}
   */
  dedupe(key, queryFn, metrics) {
    if (this._map.has(key)) {
      if (metrics) metrics.inflight();
      return this._map.get(key);
    }

    const promise = (async () => {
      try {
        return await queryFn();
      } finally {
        this._map.delete(key);
      }
    })();

    this._map.set(key, promise);
    return promise;
  }

  /**
   * Returns the number of in-flight requests.
   *
   * @returns {number}
   */
  get size() {
    return this._map.size;
  }

  /**
   * Removes all in-flight entries (for testing / shutdown).
   */
  clear() {
    this._map.clear();
  }
}

module.exports = { InFlight };
