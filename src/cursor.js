'use strict';

/**
 * src/cursor.js
 *
 * CachedCursor wraps MongoDB's FindCursor.
 *
 * Intercepts query materialization (toArray()) to serve results from cache or
 * populate the cache on miss.
 *
 * Chainable query modifiers update the recorded cursor state so that a deterministic
 * cache key can be produced at materialization time.
 *
 * Streaming consumption methods (next(), hasNext(), forEach(), for-await-of) pass
 * through directly to MongoDB without caching.
 */

const { executeCachedRead } = require('./reader');

class CachedCursor {
  /**
   * @param {object} params
   * @param {FindCursor}  params.realCursor
   * @param {object}      params.state
   * @param {object}      params.engine
   * @param {string}      params.collKey
   * @param {string|null} params.scope
   * @param {object}      params.callOptions
   */
  constructor({ realCursor, state, engine, collKey, scope, callOptions }) {
    this._realCursor = realCursor;
    this._state = { ...state };
    this._engine = engine;
    this._collKey = collKey;
    this._scope = scope;
    this._callOptions = callOptions;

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
    this._state.sort = direction !== undefined ? { [sortSpec]: direction } : sortSpec;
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

  projection(projection) {
    return this.project(projection);
  }

  filter(filter) {
    this._state.filter = filter;
    this._realCursor.filter(filter);
    return this;
  }

  hint(hint) {
    this._state.hint = hint;
    this._realCursor.hint(hint);
    return this;
  }

  collation(collation) {
    this._state.collation = collation;
    this._realCursor.collation(collation);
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

  allowDiskUse(enable) {
    this._state.allowDiskUse = enable;
    this._realCursor.allowDiskUse(enable);
    return this;
  }

  // ── materialization ───────────────────────────────────────────────────────

  toArray() {
    return executeCachedRead({
      engine: this._engine,
      collKey: this._collKey,
      collName: this._state.collection,
      keyParams: {
        isCursor: true,
        cursorState: this._state,
        scope: this._scope,
      },
      callOptions: this._callOptions,
      driverCall: () => this._realCursor.toArray(),
    });
  }

  // ── streaming pass-through ────────────────────────────────────────────────

  forEach(callback) {
    return this._realCursor.forEach(callback);
  }

  next() {
    return this._realCursor.next();
  }

  hasNext() {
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
