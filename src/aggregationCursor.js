'use strict';

/**
 * src/aggregationCursor.js
 *
 * CachedAggregationCursor wraps MongoDB's AggregationCursor.
 *
 * Pipelines containing write stages ($out or $merge) are executed against MongoDB
 * and immediately evict both the source and target collections.
 *
 * Read-only pipelines are intercepted at .toArray() and served from cache.
 */

const { executeCachedRead } = require('./reader');
const { evictOnWrite } = require('./invalidation/write');

class CachedAggregationCursor {
  /**
   * @param {object} params
   * @param {AggregationCursor} params.realCursor
   * @param {Array}             params.pipeline
   * @param {object}            params.options
   * @param {object}            params.engine
   * @param {string}            params.collKey
   * @param {string}            params.dbName
   * @param {string}            params.collName
   * @param {string|null}       params.scope
   * @param {object}            params.callOptions
   */
  constructor({ realCursor, pipeline, options, engine, collKey, dbName, collName, scope, callOptions }) {
    this._realCursor = realCursor;
    this._pipeline = Array.isArray(pipeline) ? pipeline : [];
    this._options = { ...options };
    this._engine = engine;
    this._collKey = collKey;
    this._dbName = dbName;
    this._collName = collName;
    this._scope = scope;
    this._callOptions = callOptions;

    const { isWrite, targets } = inspectPipeline(this._pipeline);
    this._isWrite = isWrite;
    this._targets = targets;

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

  batchSize(n) {
    this._options.batchSize = n;
    this._realCursor.batchSize(n);
    return this;
  }

  maxTimeMS(ms) {
    this._options.maxTimeMS = ms;
    this._realCursor.maxTimeMS(ms);
    return this;
  }

  comment(c) {
    this._options.comment = c;
    this._realCursor.comment(c);
    return this;
  }

  hint(h) {
    this._options.hint = h;
    this._realCursor.hint(h);
    return this;
  }

  allowDiskUse(enable) {
    this._options.allowDiskUse = enable;
    this._realCursor.allowDiskUse(enable);
    return this;
  }

  // ── materialization ───────────────────────────────────────────────────────

  async toArray() {
    if (this._isWrite) {
      const result = await this._realCursor.toArray();
      this._evictAll();
      return result;
    }

    return executeCachedRead({
      engine: this._engine,
      collKey: this._collKey,
      collName: this._collName,
      keyParams: {
        db: this._dbName,
        collection: this._collName,
        op: 'aggregate',
        filter: this._pipeline,
        options: this._options,
        scope: this._scope,
      },
      callOptions: this._callOptions,
      driverCall: () => this._realCursor.toArray(),
    });
  }

  // ── streaming ─────────────────────────────────────────────────────────────

  async next() {
    const result = await this._realCursor.next();
    if (this._isWrite) this._evictAll();
    return result;
  }

  hasNext() {
    return this._realCursor.hasNext();
  }

  async forEach(callback) {
    const result = await this._realCursor.forEach(callback);
    if (this._isWrite) this._evictAll();
    return result;
  }

  close() {
    return this._realCursor.close();
  }

  [Symbol.asyncIterator]() {
    return this._realCursor[Symbol.asyncIterator]();
  }

  // ── private ───────────────────────────────────────────────────────────────

  _evictAll() {
    const { store, generations, metrics } = this._engine;
    evictOnWrite(store, generations, this._collKey, metrics);
    for (let i = 0; i < this._targets.length; i++) {
      const t = this._targets[i];
      const targetDb = t.db || this._dbName;
      const targetKey = `${targetDb}.${t.coll}`;
      evictOnWrite(store, generations, targetKey, metrics);
    }
  }
}

/**
 * Inspects pipeline for write stages ($out / $merge) and extracts target collections.
 *
 * @param {Array} pipeline
 * @returns {{ isWrite: boolean, targets: Array<{ db?: string, coll: string }> }}
 */
function inspectPipeline(pipeline) {
  if (!Array.isArray(pipeline)) return { isWrite: false, targets: [] };
  const targets = [];
  let isWrite = false;

  for (let i = 0; i < pipeline.length; i++) {
    const stage = pipeline[i];
    if (!stage || typeof stage !== 'object') continue;

    if ('$out' in stage) {
      isWrite = true;
      const val = stage.$out;
      if (typeof val === 'string') {
        targets.push({ coll: val });
      } else if (val && typeof val === 'object' && val.coll) {
        targets.push({ db: val.db, coll: val.coll });
      }
    } else if ('$merge' in stage) {
      isWrite = true;
      const val = stage.$merge;
      if (typeof val === 'string') {
        targets.push({ coll: val });
      } else if (val && typeof val === 'object') {
        const into = val.into;
        if (typeof into === 'string') {
          targets.push({ coll: into });
        } else if (into && typeof into === 'object' && into.coll) {
          targets.push({ db: into.db, coll: into.coll });
        }
      }
    }
  }

  return { isWrite, targets };
}

module.exports = { CachedAggregationCursor, inspectPipeline };
