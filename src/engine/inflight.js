'use strict';

/**
 * src/engine/inflight.js
 *
 * Stampede (thundering-herd) protection.
 *
 * Concurrent misses on the same cache key join the same in-flight Promise so that
 * MongoDB is only queried once. Waiters all resolve simultaneously when the query
 * completes. If an error occurs, it is propagated to all waiters, and the in-flight
 * promise is removed so subsequent requests retry.
 */

class InFlight {
  constructor() {
    /** @type {Map<string, Promise<any>>} */
    this._map = new Map();
  }

  /**
   * Checks whether a request for `key` is currently in flight.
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
   * @param {string}            key
   * @param {() => Promise<*>}  queryFn
   * @param {object|null}       [metrics]
   * @returns {Promise<*>}
   */
  dedupe(key, queryFn, metrics = null) {
    const existing = this._map.get(key);
    if (existing) {
      if (metrics) metrics.inflight();
      return existing;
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
   * Like dedupe(), but also reports whether the caller was the leader
   * (first to initiate the query) or a waiter that joined an in-flight promise.
   *
   * @param {string}            key
   * @param {() => Promise<*>}  queryFn
   * @param {object|null}       [metrics]
   * @returns {Promise<{ result: *, isLeader: boolean }>}
   */
  async dedupeWithRole(key, queryFn, metrics = null) {
    const existing = this._map.get(key);
    if (existing) {
      if (metrics) metrics.inflight();
      const result = await existing;
      return { result, isLeader: false };
    }

    const promise = (async () => {
      try {
        return await queryFn();
      } finally {
        this._map.delete(key);
      }
    })();

    this._map.set(key, promise);
    const result = await promise;
    return { result, isLeader: true };
  }

  get size() {
    return this._map.size;
  }

  clear() {
    this._map.clear();
  }
}

module.exports = { InFlight };
