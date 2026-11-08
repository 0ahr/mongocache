'use strict';

/**
 * collection.js
 *
 * CachedCollection wraps the driver's Collection and routes each method call
 * through the appropriate path:
 *
 *   cacheable_read   → check cache → DB on miss → store result
 *   find             → return CachedCursor
 *   aggregate        → return CachedAggregationCursor
 *   write            → DB → evict collection cache on success
 *   schema_mutating  → DB → evict collection cache on success
 *   schema_read      → DB (pass-through, no cache)
 *   passthrough      → DB (pass-through, no cache, no eviction)
 *   unknown          → DB (pass-through, safe default)
 *
 * Per-call options (passed in the options argument):
 *   cache: false         – bypass cache for this call
 *   cacheTtlMs: number   – override TTL for this call
 *   cacheScope: string   – user scope for this call
 *   clone: false         – skip result cloning (caller promises no mutation)
 *
 * These are stripped before arguments reach the driver.
 */

const { buildKey } = require('./keys');
const { deepClone } = require('./clone');
const { evictOnWrite } = require('./invalidation/write');
const { CachedCursor } = require('./cursor');
const { CachedAggregationCursor } = require('./aggregationCursor');

class CachedCollection {
  /**
   * @param {Collection}  realCollection - driver Collection instance
   * @param {string}      dbName
   * @param {CacheEngine} engine - { store, inflight, generations, config, metrics }
   * @param {string|null} clientScope - client-level cacheScope
   */
  constructor(realCollection, dbName, engine, clientScope = null) {
    this._real = realCollection;
    this._dbName = dbName;
    this._collName = realCollection.collectionName;
    this._collKey = `${dbName}.${this._collName}`;
    this._engine = engine;
    this._clientScope = clientScope;

    // Proxy: any method not explicitly overridden is forwarded to the driver
    return new Proxy(this, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        const driverVal = target._real[prop];
        if (typeof driverVal === 'function') {
          return (...args) => {
            const res = driverVal.apply(target._real, args);
            return res === target._real ? receiver : res;
          };
        }
        return driverVal;
      },
    });
  }

  // ── property forwards ─────────────────────────────────────────────────────

  get collectionName() { return this._real.collectionName; }
  get dbName() { return this._real.dbName; }
  get namespace() { return this._real.namespace; }
  get readConcern() { return this._real.readConcern; }
  get writeConcern() { return this._real.writeConcern; }
  get readPreference() { return this._real.readPreference; }
  get bsonOptions() { return this._real.bsonOptions; }

  // ── read routing helper ───────────────────────────────────────────────────

  async _read({ op, filter, options, callOptions, driverCall }) {
    const { store, inflight, generations, config, metrics } = this._engine;

    const bypass = callOptions.cache === false;
    const session = options && options.session;
    const scope = callOptions.cacheScope ?? this._clientScope;

    if (bypass || !config.enabled || session) {
      if (metrics && bypass) metrics.bypass();
      return driverCall();
    }

    const { key } = buildKey({
      db: this._dbName,
      collection: this._collName,
      op,
      filter,
      options,
      scope,
    });

    const ttlMs = callOptions.cacheTtlMs ?? config.defaultTtlMs;
    const shouldClone = callOptions.clone !== false && config.clone !== false;

    const timer = metrics ? metrics.startTimer() : null;
    const cached = store.get(key);
    if (cached) {
      if (metrics) {
        metrics.hit(this._collName);
        timer.end('hit');
      }
      return shouldClone ? deepClone(cached.value) : cached.value;
    }

    if (metrics) metrics.miss(this._collName);

    const genBefore = generations.get(this._collKey);

    const result = await inflight.dedupe(key, driverCall, metrics);

    if (timer) timer.end('miss');

    const genAfter = generations.get(this._collKey);
    if (genBefore === genAfter) {
      store.set(key, shouldClone ? deepClone(result) : result, {
        ttlMs,
        collection: this._collKey,
      });
    }

    return shouldClone ? deepClone(result) : result;
  }

  // ── write routing helper ──────────────────────────────────────────────────

  async _write(method, args) {
    const result = await this._real[method](...args);
    const { store, generations, metrics } = this._engine;
    evictOnWrite(store, generations, this._collKey, metrics);
    return result;
  }

  // ── cacheable reads ───────────────────────────────────────────────────────

  findOne(filter = {}, options = {}) {
    const { callOptions, driverOptions } = extractCallOptions(options);
    return this._read({
      op: 'findOne',
      filter,
      options: driverOptions,
      callOptions,
      driverCall: () => this._real.findOne(filter, driverOptions),
    });
  }

  countDocuments(filter = {}, options = {}) {
    const { callOptions, driverOptions } = extractCallOptions(options);
    return this._read({
      op: 'countDocuments',
      filter,
      options: driverOptions,
      callOptions,
      driverCall: () => this._real.countDocuments(filter, driverOptions),
    });
  }

  estimatedDocumentCount(options = {}) {
    const { callOptions, driverOptions } = extractCallOptions(options);
    return this._read({
      op: 'estimatedDocumentCount',
      filter: {},
      options: driverOptions,
      callOptions,
      driverCall: () => this._real.estimatedDocumentCount(driverOptions),
    });
  }

  distinct(key, filter = {}, options = {}) {
    let actualFilter = filter;
    let actualOptions = options;
    if (arguments.length === 2 && isOnlyCacheOptions(filter)) {
      actualOptions = filter;
      actualFilter = {};
    }
    const { callOptions, driverOptions } = extractCallOptions(actualOptions);
    return this._read({
      op: 'distinct',
      filter: { _key: key, _query: actualFilter },
      options: driverOptions,
      callOptions,
      driverCall: () => this._real.distinct(key, actualFilter, driverOptions),
    });
  }

  // ── cursors ───────────────────────────────────────────────────────────────

  find(filter = {}, options = {}) {
    const { callOptions, driverOptions } = extractCallOptions(options);
    const scope = callOptions.cacheScope ?? this._clientScope;

    const realCursor = this._real.find(filter, driverOptions);

    const state = {
      db: this._dbName,
      collection: this._collName,
      filter,
      projection: driverOptions.projection ?? null,
      sort: driverOptions.sort ?? null,
      limit: driverOptions.limit ?? null,
      skip: driverOptions.skip ?? null,
      hint: driverOptions.hint ?? null,
      collation: driverOptions.collation ?? null,
      batchSize: driverOptions.batchSize ?? null,
      maxTimeMS: driverOptions.maxTimeMS ?? null,
      comment: driverOptions.comment ?? null,
    };

    return new CachedCursor({
      realCursor,
      state,
      engine: this._engine,
      collKey: this._collKey,
      scope,
      callOptions,
    });
  }

  aggregate(pipeline = [], options = {}) {
    const { callOptions, driverOptions } = extractCallOptions(options);
    const scope = callOptions.cacheScope ?? this._clientScope;

    const realCursor = this._real.aggregate(pipeline, driverOptions);

    return new CachedAggregationCursor({
      realCursor,
      pipeline,
      options: driverOptions,
      engine: this._engine,
      collKey: this._collKey,
      dbName: this._dbName,
      collName: this._collName,
      scope,
      callOptions,
    });
  }

  // ── writes ────────────────────────────────────────────────────────────────

  insertOne(...args) { return this._write('insertOne', args); }
  insertMany(...args) { return this._write('insertMany', args); }
  updateOne(...args) { return this._write('updateOne', args); }
  updateMany(...args) { return this._write('updateMany', args); }
  replaceOne(...args) { return this._write('replaceOne', args); }
  deleteOne(...args) { return this._write('deleteOne', args); }
  deleteMany(...args) { return this._write('deleteMany', args); }
  findOneAndUpdate(...args) { return this._write('findOneAndUpdate', args); }
  findOneAndReplace(...args) { return this._write('findOneAndReplace', args); }
  findOneAndDelete(...args) { return this._write('findOneAndDelete', args); }
  bulkWrite(...args) { return this._write('bulkWrite', args); }

  // ── schema mutating ───────────────────────────────────────────────────────

  createIndex(...args) { return this._write('createIndex', args); }
  createIndexes(...args) { return this._write('createIndexes', args); }
  dropIndex(...args) { return this._write('dropIndex', args); }
  dropIndexes(...args) { return this._write('dropIndexes', args); }
  drop(...args) { return this._write('drop', args); }
  rename(...args) { return this._write('rename', args); }
  createSearchIndex(...args) { return this._write('createSearchIndex', args); }
  createSearchIndexes(...args) { return this._write('createSearchIndexes', args); }
  updateSearchIndex(...args) { return this._write('updateSearchIndex', args); }
  dropSearchIndex(...args) { return this._write('dropSearchIndex', args); }

  // ── schema reads ──────────────────────────────────────────────────────────

  listIndexes(...args) { return this._real.listIndexes(...args); }
  indexes(...args) { return this._real.indexes(...args); }
  indexExists(...args) { return this._real.indexExists(...args); }
  indexInformation(...args) { return this._real.indexInformation(...args); }
  listSearchIndexes(...args) { return this._real.listSearchIndexes(...args); }

  // ── pass-through ──────────────────────────────────────────────────────────

  watch(...args) { return this._real.watch(...args); }
  initializeOrderedBulkOp(...args) { return this._real.initializeOrderedBulkOp(...args); }
  initializeUnorderedBulkOp(...args) { return this._real.initializeUnorderedBulkOp(...args); }
}

function extractCallOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return { callOptions: {}, driverOptions: options ?? {} };
  }
  const { cache, cacheTtlMs, cacheScope, clone, ...driverOptions } = options;
  return {
    callOptions: { cache, cacheTtlMs, cacheScope, clone },
    driverOptions,
  };
}

function isOnlyCacheOptions(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const keys = Object.keys(obj);
  if (keys.length === 0) return false;
  const cacheKeys = new Set(['cache', 'cacheTtlMs', 'cacheScope', 'clone']);
  return keys.every(k => cacheKeys.has(k));
}

module.exports = { CachedCollection };
