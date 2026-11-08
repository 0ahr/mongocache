'use strict';

/**
 * cursor.js
 *
 * CachedCursor wraps the driver's FindCursor and intercepts the point where
 * documents are materialized so results can be served from (or stored into)
 * the cache.
 *
 * How it works:
 *   1. `Collection.find()` returns a CachedCursor instead of the driver cursor.
 *   2. Chainable modifiers (sort, limit, skip, project, hint, collation) update
 *      the recorded state and return `this`.
 *   3. `toArray()` builds the cache key from the recorded state.
 *      - On a hit: returns a clone of the cached array.
 *      - On a miss: runs the real cursor, caches the result, returns it.
 *   4. Streaming methods (for-await, next(), hasNext(), forEach()) are
 *      forwarded to the real cursor without caching in version 1.
 *      This keeps the first version correct and simple.
 *
 * The CachedCursor also exposes the full driver cursor interface via a Proxy
 * so that any method we have not explicitly wrapped is forwarded transparently.
 */

const { buildCursorKey } = require('./keys');
const { deepClone } = require('./clone');

class CachedCursor {
  /**
   * @param {object} params
   * @param {FindCursor}  params.realCursor  - driver cursor instance
   * @param {object}      params.state       - initial cursor state
   * @param {CacheEngine} params.engine      - { store, inflight, generations, config, metrics }
   * @param {string}      params.collKey     - "<db>.<collection>"
   * @param {string|null} params.scope       - user cache scope
   * @param {object}      params.callOptions - per-call options ({ cache, cacheTtlMs, clone })
   */
  constructor({ realCursor, state, engine, collKey, scope, callOptions }) {
    this._realCursor = realCursor;
    this._state = { ...state };
    this._engine = engine;
    this._collKey = collKey;
    this._scope = scope;
    this._callOptions = callOptions;

    // Return a Proxy so unknown methods are transparently forwarded
    return new Proxy(this, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        const driverVal = target._realCursor[prop];
        if (typeof driverVal === 'function') {
          return (...args) => {
            const res = driverVal.apply(target._realCursor, args);
            return res === target._realCursor ? receiver : res;
          };
        }
        return driverVal;
      },
    });
  }

  // ── chainable modifiers ───────────────────────────────────────────────────

  sort(sortSpec, direction) {
    if (direction !== undefined) {
      this._state.sort = { [sortSpec]: direction };
    } else {
      this._state.sort = sortSpec;
    }
    this._realCursor.sort(sortSpec, direction);
    return this;
  }

  limit(n) {
    this._state.limit = n;
    this._realCursor.limit(n);
    return this;
  }

  skip(n) {
    this._state.skip = n;
    this._realCursor.skip(n);
    return this;
  }

  project(projection) {
    this._state.projection = projection;
    this._realCursor.project(projection);
    return this;
  }

  hint(hint) {
    this._state.hint = hint;
    this._realCursor.hint(hint);
    return this;
  }

  collation(options) {
    this._state.collation = options;
    this._realCursor.collation(options);
    return this;
  }

  batchSize(n) {
    this._state.batchSize = n;
    this._realCursor.batchSize(n);
    return this;
  }

  maxTimeMS(ms) {
    this._state.maxTimeMS = ms;
    this._realCursor.maxTimeMS(ms);
    return this;
  }

  comment(c) {
    this._state.comment = c;
    this._realCursor.comment(c);
    return this;
  }

  // ── materialization ───────────────────────────────────────────────────────

  async toArray() {
    const { store, inflight, generations, config, metrics } = this._engine;
    const opts = this._callOptions;

    // Bypass?
    const bypass = opts.cache === false;
    if (bypass || !config.enabled) {
      if (metrics && bypass) metrics.bypass();
      return this._realCursor.toArray();
    }

    // Session-bound? bypass
    if (opts.session) {
      return this._realCursor.toArray();
    }

    const { key } = buildCursorKey(this._state, this._scope);
    const ttlMs = opts.cacheTtlMs ?? config.defaultTtlMs;
    const shouldClone = opts.clone !== false && config.clone !== false;

    // Check cache
    const timer = metrics ? metrics.startTimer() : null;
    const cached = store.get(key);
    if (cached) {
      if (metrics) {
        metrics.hit(this._state.collection);
        timer.end('hit');
      }
      return shouldClone ? deepClone(cached.value) : cached.value;
    }

    if (metrics) metrics.miss(this._state.collection);

    // Record generation before the DB call
    const genBefore = generations.get(this._collKey);

    const result = await inflight.dedupe(key, async () => {
      const docs = await this._realCursor.toArray();
      return docs;
    }, metrics);

    if (timer) timer.end('miss');

    // Store only if generation is unchanged (no write happened during query)
    const genAfter = generations.get(this._collKey);
    if (genBefore === genAfter) {
      store.set(key, shouldClone ? deepClone(result) : result, {
        ttlMs,
        collection: this._collKey,
      });
    }

    return shouldClone ? deepClone(result) : result;
  }

  // ── streaming (pass-through in v1) ────────────────────────────────────────

  async forEach(callback) {
    return this._realCursor.forEach(callback);
  }

  async next() {
    return this._realCursor.next();
  }

  async hasNext() {
    return this._realCursor.hasNext();
  }

  close() {
    return this._realCursor.close();
  }

  [Symbol.asyncIterator]() {
    return this._realCursor[Symbol.asyncIterator]();
  }
}

module.exports = { CachedCursor };
