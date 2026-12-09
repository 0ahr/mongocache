'use strict';

/**
 * src/driver.js
 *
 * Consolidated MongoDB driver subclasses & change-stream invalidation:
 *   - CachedFindCursor, CachedAggregationCursor, inspectPipeline
 *   - CachedCollection, CachedDb, CachedMongoClient
 *   - ChangeStreamInvalidator
 */

const {
  MongoClient: DriverMongoClient,
  Db: DriverDb,
  Collection: DriverCollection,
  FindCursor: DriverFindCursor,
  AggregationCursor: DriverAggregationCursor,
} = require('mongodb');

const {
  resolveConfig,
  Store,
  InFlight,
  Generations,
  Metrics,
  bumpBeforeWrite,
  evictOnWrite,
  evictOnDatabaseWrite,
  shouldEvictOnWriteError,
  executeCachedRead,
} = require('./engine');

function extractCallOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return { callOptions: {}, driverOptions: options ?? {} };
  }
  const { cache, cacheTtlMs, cacheScope, clone, ...driverOptions } = options;
  return { callOptions: { cache, cacheTtlMs, cacheScope, clone }, driverOptions };
}

function markCursorExhausted(cursor) {
  if (!cursor.initialized) {
    cursor.initialized = true;
    cursor.isClosed = true;
    cursor.hasEmittedClose = true;
    if (cursor.cursorSession == null && cursor.abortListener == null) {
      cursor.client?.s?.activeCursors?.delete(cursor);
      return null;
    }
    return cursor.cleanup().catch(() => {});
  }
  return null;
}

async function applyUserTransform(docs, userTransform) {
  const out = [];
  for (let i = 0; i < docs.length; i++) {
    const mapped = await userTransform(docs[i]);
    if (mapped === null) break;
    out.push(mapped);
  }
  return out;
}

// ── CachedFindCursor ──────────────────────────────────────────────────────────

class CachedFindCursor extends DriverFindCursor {
  constructor(client, namespace, filter = {}, options = {}, cacheCtx = {}) {
    super(client, namespace, filter, options);
    this._mcEngine = cacheCtx.engine;
    this._mcCollKey = cacheCtx.collKey;
    this._mcScope = cacheCtx.scope ?? null;
    this._mcCallOptions = cacheCtx.callOptions || {};
    this._mcExplicitSession = cacheCtx.explicitSession;
    this._mcUserOptions = cacheCtx.userOptions ? { ...cacheCtx.userOptions } : {};
  }

  sort(s, dir) { super.sort(s, dir); this._mcUserOptions.sort = this.findOptions.sort; return this; }
  limit(v) { super.limit(v); this._mcUserOptions.limit = v; return this; }
  skip(v) { super.skip(v); this._mcUserOptions.skip = v; return this; }
  project(v) { super.project(v); this._mcUserOptions.projection = v; return this; }
  projection(v) { return this.project(v); }
  hint(v) { super.hint(v); this._mcUserOptions.hint = v; return this; }
  min(v) { super.min(v); this._mcUserOptions.min = v; return this; }
  max(v) { super.max(v); this._mcUserOptions.max = v; return this; }
  collation(v) { super.collation(v); this._mcUserOptions.collation = v; return this; }
  returnKey(v) { super.returnKey(v); this._mcUserOptions.returnKey = v; return this; }
  showRecordId(v) { super.showRecordId(v); this._mcUserOptions.showRecordId = v; return this; }
  allowDiskUse(v) { super.allowDiskUse(v); this._mcUserOptions.allowDiskUse = this.findOptions.allowDiskUse; return this; }
  comment(v) { super.comment(v); this._mcUserOptions.comment = v; return this; }
  maxTimeMS(v) { super.maxTimeMS(v); this._mcUserOptions.maxTimeMS = v; return this; }
  maxAwaitTimeMS(v) { super.maxAwaitTimeMS(v); this._mcUserOptions.maxAwaitTimeMS = v; return this; }
  batchSize(v) { super.batchSize(v); this._mcUserOptions.batchSize = v; return this; }
  withReadPreference(rp) { super.withReadPreference(rp); this._mcUserOptions.readPreference = this.cursorOptions.readPreference; return this; }
  withReadConcern(rc) { super.withReadConcern(rc); this._mcUserOptions.readConcern = this.cursorOptions.readConcern; return this; }
  addCursorFlag(f, v) { super.addCursorFlag(f, v); this._mcUserOptions[f] = v; return this; }
  addQueryModifier(n, v) {
    super.addQueryModifier(n, v);
    const field = n.slice(1);
    if (field === 'orderby') this._mcUserOptions.sort = this.findOptions.sort;
    else if (field === 'showDiskLoc') this._mcUserOptions.showRecordId = v;
    else if (field !== 'query') this._mcUserOptions[field] = v;
    return this;
  }

  clone() {
    const clonedOptions = { ...this.findOptions, ...this.cursorOptions };
    delete clonedOptions.session;
    return new CachedFindCursor(this.client, this.namespace, this.cursorFilter, clonedOptions, {
      engine: this._mcEngine,
      collKey: this._mcCollKey,
      scope: this._mcScope,
      callOptions: this._mcCallOptions,
      explicitSession: undefined,
      userOptions: this._mcUserOptions,
    });
  }

  async toArray() {
    this.signal?.throwIfAborted();
    if (this.initialized || this.isClosed || this.numReturned > 0 || !this._mcEngine) {
      return await super.toArray();
    }

    const ns = this.namespace;
    const userTransform = this.transform;
    const rawDocs = await executeCachedRead({
      engine: this._mcEngine,
      collKey: this._mcCollKey,
      collName: ns.collection,
      keyParams: {
        db: ns.db,
        collection: ns.collection,
        op: 'find',
        filter: this.cursorFilter,
        options: this._mcUserOptions,
        scope: this._mcScope,
      },
      callOptions: {
        ...this._mcCallOptions,
        session: this._mcExplicitSession ?? this.cursorSession,
      },
      driverCall: async () => {
        if (userTransform != null) {
          this.transform = undefined;
          try { return await super.toArray(); } finally { this.transform = userTransform; }
        }
        return await super.toArray();
      },
    });

    const cleanupPromise = markCursorExhausted(this);
    if (cleanupPromise) await cleanupPromise;

    return userTransform != null ? applyUserTransform(rawDocs, userTransform) : rawDocs;
  }
}

// ── CachedAggregationCursor ───────────────────────────────────────────────────

function inspectPipeline(pipeline, defaultDb = '') {
  if (!Array.isArray(pipeline)) return { isWrite: false, targets: [], dependencies: [] };
  const targets = [];
  const dependencies = [];
  let isWrite = false;

  const scanStages = (stages) => {
    if (!Array.isArray(stages)) return;
    for (let i = 0; i < stages.length; i++) {
      const stage = stages[i];
      if (!stage || typeof stage !== 'object') continue;

      if ('$out' in stage) {
        isWrite = true;
        const val = stage.$out;
        if (typeof val === 'string') targets.push({ coll: val });
        else if (val && typeof val === 'object' && val.coll) targets.push({ db: val.db, coll: val.coll });
      } else if ('$merge' in stage) {
        isWrite = true;
        const val = stage.$merge;
        if (typeof val === 'string') targets.push({ coll: val });
        else if (val && typeof val === 'object') {
          const into = val.into;
          if (typeof into === 'string') targets.push({ coll: into });
          else if (into && typeof into === 'object' && into.coll) targets.push({ db: into.db, coll: into.coll });
        }
      } else if ('$lookup' in stage && stage.$lookup && typeof stage.$lookup === 'object') {
        const from = stage.$lookup.from;
        if (typeof from === 'string' && defaultDb) dependencies.push(`${defaultDb}.${from}`);
        else if (from && typeof from === 'object' && from.coll) dependencies.push(`${from.db || defaultDb}.${from.coll}`);
        if (Array.isArray(stage.$lookup.pipeline)) scanStages(stage.$lookup.pipeline);
      } else if ('$graphLookup' in stage && stage.$graphLookup && typeof stage.$graphLookup === 'object') {
        if (typeof stage.$graphLookup.from === 'string' && defaultDb) {
          dependencies.push(`${defaultDb}.${stage.$graphLookup.from}`);
        }
      } else if ('$unionWith' in stage && stage.$unionWith) {
        const uw = stage.$unionWith;
        if (typeof uw === 'string' && defaultDb) dependencies.push(`${defaultDb}.${uw}`);
        else if (uw && typeof uw === 'object') {
          if (typeof uw.coll === 'string' && defaultDb) dependencies.push(`${defaultDb}.${uw.coll}`);
          if (Array.isArray(uw.pipeline)) scanStages(uw.pipeline);
        }
      } else if ('$facet' in stage && stage.$facet && typeof stage.$facet === 'object') {
        for (const sub of Object.values(stage.$facet)) scanStages(sub);
      }
    }
  };

  scanStages(pipeline);
  return { isWrite, targets, dependencies };
}

class CachedAggregationCursor extends DriverAggregationCursor {
  constructor(client, namespace, pipeline = [], options = {}, cacheCtx = {}) {
    super(client, namespace, pipeline, options);
    this._mcEngine = cacheCtx.engine;
    this._mcCollKey = cacheCtx.collKey;
    this._mcScope = cacheCtx.scope ?? null;
    this._mcCallOptions = cacheCtx.callOptions || {};
    this._mcExplicitSession = cacheCtx.explicitSession;
    this._mcUserOptions = cacheCtx.userOptions ? { ...cacheCtx.userOptions } : {};
  }

  batchSize(v) { super.batchSize(v); this._mcUserOptions.batchSize = v; return this; }
  maxTimeMS(v) { super.maxTimeMS(v); this._mcUserOptions.maxTimeMS = v; return this; }
  comment(v) { super.comment(v); this._mcUserOptions.comment = v; return this; }
  hint(v) { super.hint(v); this._mcUserOptions.hint = v; return this; }
  allowDiskUse(v) { super.allowDiskUse(v); this._mcUserOptions.allowDiskUse = v; return this; }
  withReadPreference(rp) { super.withReadPreference(rp); this._mcUserOptions.readPreference = this.cursorOptions.readPreference; return this; }
  withReadConcern(rc) { super.withReadConcern(rc); this._mcUserOptions.readConcern = this.cursorOptions.readConcern; return this; }

  clone() {
    const clonedOptions = { ...this.aggregateOptions, ...this.cursorOptions };
    delete clonedOptions.session;
    return new CachedAggregationCursor(this.client, this.namespace, [...this.pipeline], clonedOptions, {
      engine: this._mcEngine,
      collKey: this._mcCollKey,
      scope: this._mcScope,
      callOptions: this._mcCallOptions,
      explicitSession: undefined,
      userOptions: this._mcUserOptions,
    });
  }

  async toArray() {
    this.signal?.throwIfAborted();
    const { isWrite, targets, dependencies } = inspectPipeline(this.pipeline, this.namespace.db);

    if (isWrite) {
      const targetKeys = this._resolveTargetKeys(targets);
      this._bumpAll(targetKeys);
      try {
        const result = await super.toArray();
        this._evictAll(targetKeys);
        return result;
      } catch (err) {
        if (shouldEvictOnWriteError(err)) this._evictAll(targetKeys);
        throw err;
      }
    }

    if (this.initialized || this.isClosed || !this._mcEngine || !this.namespace.collection) {
      return await super.toArray();
    }

    const ns = this.namespace;
    const userTransform = this.transform;
    const rawDocs = await executeCachedRead({
      engine: this._mcEngine,
      collKey: this._mcCollKey,
      collName: ns.collection,
      extraDependencies: dependencies,
      keyParams: {
        db: ns.db,
        collection: ns.collection,
        op: 'aggregate',
        filter: this.pipeline,
        options: this._mcUserOptions,
        scope: this._mcScope,
      },
      callOptions: {
        ...this._mcCallOptions,
        session: this._mcExplicitSession ?? this.cursorSession,
      },
      driverCall: async () => {
        if (userTransform != null) {
          this.transform = undefined;
          try { return await super.toArray(); } finally { this.transform = userTransform; }
        }
        return await super.toArray();
      },
    });

    const cleanupPromise = markCursorExhausted(this);
    if (cleanupPromise) await cleanupPromise;

    return userTransform != null ? applyUserTransform(rawDocs, userTransform) : rawDocs;
  }

  async next() {
    const { isWrite, targets } = inspectPipeline(this.pipeline, this.namespace.db);
    const result = await super.next();
    if (isWrite) this._evictAll(this._resolveTargetKeys(targets));
    return result;
  }

  async forEach(callback) {
    const { isWrite, targets } = inspectPipeline(this.pipeline, this.namespace.db);
    const result = await super.forEach(callback);
    if (isWrite) this._evictAll(this._resolveTargetKeys(targets));
    return result;
  }

  async *[Symbol.asyncIterator]() {
    const { isWrite, targets } = inspectPipeline(this.pipeline, this.namespace.db);
    if (!isWrite) { yield* super[Symbol.asyncIterator](); return; }
    const targetKeys = this._resolveTargetKeys(targets);
    this._bumpAll(targetKeys);
    try { yield* super[Symbol.asyncIterator](); } finally { this._evictAll(targetKeys); }
  }

  stream(options) {
    const readable = super.stream(options);
    const { isWrite, targets } = inspectPipeline(this.pipeline, this.namespace.db);
    if (isWrite) {
      const targetKeys = this._resolveTargetKeys(targets);
      const evict = () => this._evictAll(targetKeys);
      readable.once('end', evict);
      readable.once('close', evict);
    }
    return readable;
  }

  _resolveTargetKeys(targets) {
    const keys = [];
    if (this._mcCollKey && this.namespace.collection) keys.push(this._mcCollKey);
    for (let i = 0; i < targets.length; i++) {
      keys.push(`${targets[i].db || this.namespace.db}.${targets[i].coll}`);
    }
    return keys;
  }

  _bumpAll(keys) {
    if (!this._mcEngine) return;
    for (let i = 0; i < keys.length; i++) bumpBeforeWrite(this._mcEngine.generations, keys[i]);
  }

  _evictAll(keys) {
    if (!this._mcEngine) return;
    const sess = this._mcExplicitSession;
    if (sess && typeof sess.inTransaction === 'function' && sess.inTransaction()) {
      if (!sess._mcDirtyCollections) sess._mcDirtyCollections = new Set();
      for (let i = 0; i < keys.length; i++) sess._mcDirtyCollections.add(keys[i]);
      return;
    }
    const { store, generations, metrics, depTargets } = this._mcEngine;
    for (let i = 0; i < keys.length; i++) evictOnWrite(store, generations, keys[i], metrics, depTargets);
  }
}

// ── CachedCollection ──────────────────────────────────────────────────────────

const SINGLE_ID_FILTER_WRITES = new Set([
  'updateOne',
  'replaceOne',
  'deleteOne',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
]);

function canWriteThroughReturnedDoc(opts, result) {
  if (!result || typeof result !== 'object' || result._id === undefined) return false;
  if (!opts || opts.returnDocument !== 'after' || opts.cache === false) return false;
  if (opts.includeResultMetadata || opts.projection || opts.raw || opts.fieldsAsRaw ||
      opts.promoteValues !== undefined || opts.promoteLongs !== undefined ||
      opts.promoteBuffers !== undefined || opts.useBigInt64 !== undefined ||
      opts.bsonRegExp !== undefined || opts.enableUtf8Validation !== undefined) {
    return false;
  }
  return true;
}

function resolveWritePointTarget(method, args, result = null) {
  if (method === 'insertOne') {
    const doc = args[0];
    const idVal = (doc && typeof doc === 'object' && doc._id !== undefined)
      ? doc._id
      : (result && typeof result === 'object' ? result.insertedId : undefined);
    return idVal !== undefined ? { target: idVal, isRawId: true } : null;
  }
  if (SINGLE_ID_FILTER_WRITES.has(method) && args[0] && typeof args[0] === 'object') {
    return { target: args[0], isRawId: false };
  }
  return null;
}

function computeNonDefaultCollOptions(col) {
  const out = {};
  let hasAny = false;
  const b = col.s.bsonOptions;
  if (b) {
    if (b.raw) { out.raw = true; hasAny = true; }
    if (b.useBigInt64) { out.useBigInt64 = true; hasAny = true; }
    if (b.promoteLongs === false) { out.promoteLongs = false; hasAny = true; }
    if (b.promoteValues === false) { out.promoteValues = false; hasAny = true; }
    if (b.promoteBuffers) { out.promoteBuffers = true; hasAny = true; }
    if (b.ignoreUndefined) { out.ignoreUndefined = true; hasAny = true; }
    if (b.bsonRegExp) { out.bsonRegExp = true; hasAny = true; }
    if (b.serializeFunctions) { out.serializeFunctions = true; hasAny = true; }
    if (b.fieldsAsRaw) { out.fieldsAsRaw = b.fieldsAsRaw; hasAny = true; }
    if (b.enableUtf8Validation === false) { out.enableUtf8Validation = false; hasAny = true; }
  }
  if (col.readConcern) { out.readConcern = col.readConcern; hasAny = true; }
  if (col.readPreference && col.readPreference.mode !== 'primary') {
    out.readPreference = col.readPreference;
    hasAny = true;
  }
  return hasAny ? out : null;
}

class CachedCollection extends DriverCollection {
  constructor(db, name, options, engine, clientScope = null) {
    super(db, name, options);
    this._mcEngine = engine;
    this._mcClientScope = clientScope;
    this._mcCollKey = `${this.dbName}.${this.collectionName}`;
    this._mcCollOptDefaults = computeNonDefaultCollOptions(this);
  }

  _read({ op, filter, options, callOptions, driverCall }) {
    const scope = callOptions.cacheScope ?? this._mcClientScope;
    return executeCachedRead({
      engine: this._mcEngine,
      collKey: this._mcCollKey,
      collName: this.collectionName,
      keyParams: { db: this.dbName, collection: this.collectionName, op, filter, options, scope },
      callOptions: { ...callOptions, session: options && options.session },
      driverCall,
    });
  }

  async _write(method, args, optionsIndex = 1) {
    const opts = args[optionsIndex];
    const sess = opts && typeof opts === 'object' ? opts.session : null;
    const inTxn = Boolean(sess && typeof sess.inTransaction === 'function' && sess.inTransaction());
    const { store, generations, config, metrics, depTargets } = this._mcEngine;

    try {
      const result = await super[method](...args);
      if (inTxn) {
        if (!sess._mcDirtyCollections) sess._mcDirtyCollections = new Set();
        sess._mcDirtyCollections.add(this._mcCollKey);
      } else {
        const pointTarget = resolveWritePointTarget(method, args, result);
        evictOnWrite(store, generations, this._mcCollKey, metrics, depTargets, pointTarget);

        if (config.enabled && store && store.native &&
            (method === 'findOneAndUpdate' || method === 'findOneAndReplace') &&
            canWriteThroughReturnedDoc(opts, result)) {
          store.native.setQuery(
            this.dbName,
            this.collectionName,
            'findOne',
            { _id: result._id },
            this._mcCollOptDefaults,
            this._mcClientScope,
            result,
            config.defaultTtlMs,
            config.clone !== false
          );
        }
      }
      return result;
    } catch (err) {
      if (!inTxn && shouldEvictOnWriteError(err)) {
        const pointTarget = resolveWritePointTarget(method, args, null);
        evictOnWrite(store, generations, this._mcCollKey, metrics, depTargets, pointTarget);
      }
      throw err;
    }
  }

  findOne(filter = {}, options) {
    if (options === undefined && this._mcCollOptDefaults === null) {
      return executeCachedRead({
        engine: this._mcEngine,
        collKey: this._mcCollKey,
        collName: this.collectionName,
        keyParams: {
          db: this.dbName,
          collection: this.collectionName,
          op: 'findOne',
          filter,
          options: null,
          scope: this._mcClientScope,
        },
        callOptions: null,
        driverCall: () => super.findOne(filter),
      });
    }
    const { callOptions, driverOptions } = extractCallOptions(options);
    const keyOpts = this._mcCollOptDefaults ? { ...this._mcCollOptDefaults, ...driverOptions } : driverOptions;
    return this._read({
      op: 'findOne',
      filter,
      options: keyOpts,
      callOptions,
      driverCall: () => super.findOne(filter, driverOptions),
    });
  }

  countDocuments(filter = {}, options = {}) {
    const { callOptions, driverOptions } = extractCallOptions(options);
    return this._read({
      op: 'countDocuments',
      filter,
      options: driverOptions,
      callOptions,
      driverCall: () => super.countDocuments(filter, driverOptions),
    });
  }

  estimatedDocumentCount(options = {}) {
    const { callOptions, driverOptions } = extractCallOptions(options);
    return this._read({
      op: 'estimatedDocumentCount',
      filter: {},
      options: driverOptions,
      callOptions,
      driverCall: () => super.estimatedDocumentCount(driverOptions),
    });
  }

  distinct(key, filter = {}, options = {}) {
    const { callOptions, driverOptions } = extractCallOptions(options);
    return this._read({
      op: 'distinct',
      filter: { _key: key, _query: filter },
      options: driverOptions,
      callOptions,
      driverCall: () => super.distinct(key, filter, driverOptions),
    });
  }

  find(filter = {}, options = {}) {
    const { callOptions, driverOptions } = extractCallOptions(options);
    const scope = callOptions.cacheScope ?? this._mcClientScope;
    const keyOpts = this._mcCollOptDefaults ? { ...this._mcCollOptDefaults, ...driverOptions } : driverOptions;
    const resolved = this._mcCollOptDefaults
      ? Object.assign({}, this.s.bsonOptions, this._mcCollOptDefaults, driverOptions)
      : driverOptions;

    return new CachedFindCursor(this.client, this.s.namespace, filter, resolved, {
      engine: this._mcEngine,
      collKey: this._mcCollKey,
      scope,
      callOptions,
      explicitSession: driverOptions && driverOptions.session,
      userOptions: keyOpts,
    });
  }

  aggregate(pipeline = [], options = {}) {
    if (!Array.isArray(pipeline)) {
      throw new Error('Argument "pipeline" must be an array of aggregation stages');
    }
    const { callOptions, driverOptions } = extractCallOptions(options);
    const scope = callOptions.cacheScope ?? this._mcClientScope;
    const keyOpts = this._mcCollOptDefaults ? { ...this._mcCollOptDefaults, ...driverOptions } : driverOptions;
    const resolved = this._mcCollOptDefaults
      ? Object.assign({}, this.s.bsonOptions, this._mcCollOptDefaults, driverOptions)
      : driverOptions;

    return new CachedAggregationCursor(this.client, this.s.namespace, pipeline, resolved, {
      engine: this._mcEngine,
      collKey: this._mcCollKey,
      scope,
      callOptions,
      explicitSession: driverOptions && driverOptions.session,
      userOptions: keyOpts,
    });
  }

  insertOne(...args) { return this._write('insertOne', args, 1); }
  insertMany(...args) { return this._write('insertMany', args, 1); }
  updateOne(...args) { return this._write('updateOne', args, 2); }
  updateMany(...args) { return this._write('updateMany', args, 2); }
  replaceOne(...args) { return this._write('replaceOne', args, 2); }
  deleteOne(...args) { return this._write('deleteOne', args, 1); }
  deleteMany(...args) { return this._write('deleteMany', args, 1); }
  findOneAndUpdate(...args) { return this._write('findOneAndUpdate', args, 2); }
  findOneAndReplace(...args) { return this._write('findOneAndReplace', args, 2); }
  findOneAndDelete(...args) { return this._write('findOneAndDelete', args, 1); }
  bulkWrite(...args) { return this._write('bulkWrite', args, 1); }

  createIndex(...args) { return this._write('createIndex', args, 1); }
  createIndexes(...args) { return this._write('createIndexes', args, 1); }
  dropIndex(...args) { return this._write('dropIndex', args, 1); }
  dropIndexes(...args) { return this._write('dropIndexes', args, 0); }
  drop(...args) { return this._write('drop', args, 0); }
  createSearchIndex(...args) { return this._write('createSearchIndex', args, 1); }
  createSearchIndexes(...args) { return this._write('createSearchIndexes', args, 1); }
  updateSearchIndex(...args) { return this._write('updateSearchIndex', args, 2); }
  dropSearchIndex(...args) { return this._write('dropSearchIndex', args, 1); }

  async rename(newName, options) {
    const { store, generations, metrics, depTargets } = this._mcEngine;
    const newKey = `${this.dbName}.${newName}`;
    bumpBeforeWrite(generations, this._mcCollKey);
    bumpBeforeWrite(generations, newKey);
    try {
      await super.rename(newName, options);
      evictOnWrite(store, generations, this._mcCollKey, metrics, depTargets);
      evictOnWrite(store, generations, newKey, metrics, depTargets);
      return this.db.collection(newName, this.s.options);
    } catch (err) {
      if (shouldEvictOnWriteError(err)) {
        evictOnWrite(store, generations, this._mcCollKey, metrics, depTargets);
        evictOnWrite(store, generations, newKey, metrics, depTargets);
      }
      throw err;
    }
  }

  initializeOrderedBulkOp(options) { return this._wrapBulkOp(super.initializeOrderedBulkOp(options)); }
  initializeUnorderedBulkOp(options) { return this._wrapBulkOp(super.initializeUnorderedBulkOp(options)); }

  _wrapBulkOp(bulk) {
    if (!bulk || typeof bulk.execute !== 'function') return bulk;
    const origExecute = bulk.execute.bind(bulk);
    const collKey = this._mcCollKey;
    const engine = this._mcEngine;

    bulk.execute = async (options, ...rest) => {
      const sess = options && typeof options === 'object' ? options.session : null;
      const inTxn = Boolean(sess && typeof sess.inTransaction === 'function' && sess.inTransaction());
      if (!inTxn) bumpBeforeWrite(engine.generations, collKey);
      try {
        const res = await origExecute(options, ...rest);
        if (inTxn) {
          if (!sess._mcDirtyCollections) sess._mcDirtyCollections = new Set();
          sess._mcDirtyCollections.add(collKey);
        } else {
          evictOnWrite(engine.store, engine.generations, collKey, engine.metrics, engine.depTargets);
        }
        return res;
      } catch (err) {
        if (!inTxn && shouldEvictOnWriteError(err)) {
          evictOnWrite(engine.store, engine.generations, collKey, engine.metrics, engine.depTargets);
        }
        throw err;
      }
    };
    return bulk;
  }
}

// ── CachedDb ──────────────────────────────────────────────────────────────────

const MUTATING_CMD_KEYS = [
  'insert', 'update', 'delete', 'findAndModify', 'findandmodify', 'drop', 'createIndexes', 'dropIndexes',
];

class CachedDb extends DriverDb {
  constructor(client, databaseName, options, engine, clientScope = null) {
    super(client, databaseName, options);
    this._mcEngine = engine;
    this._mcClientScope = clientScope;
    this._engine = engine;
  }

  collection(name, options = {}) {
    if (typeof options === 'function') throw new Error('The callback form of this helper has been removed.');
    return new CachedCollection(this, name, Object.assign({}, this.s.options, options), this._mcEngine, this._mcClientScope);
  }

  aggregate(pipeline = [], options = {}) {
    const { callOptions, driverOptions } = extractCallOptions(options);
    const scope = callOptions.cacheScope ?? this._mcClientScope;
    const baseCursor = super.aggregate(pipeline, driverOptions);

    return new CachedAggregationCursor(
      this.client,
      this.s.namespace,
      baseCursor.pipeline,
      baseCursor.aggregateOptions,
      {
        engine: this._mcEngine,
        collKey: null,
        scope,
        callOptions,
        explicitSession: driverOptions && driverOptions.session,
      }
    );
  }

  async dropCollection(name, options) {
    const collKey = `${this.databaseName}.${name}`;
    if (this._mcEngine) bumpBeforeWrite(this._mcEngine.generations, collKey);
    try {
      const result = await super.dropCollection(name, options);
      if (this._mcEngine) {
        evictOnWrite(this._mcEngine.store, this._mcEngine.generations, collKey, this._mcEngine.metrics, this._mcEngine.depTargets);
      }
      return result;
    } catch (err) {
      if (this._mcEngine && shouldEvictOnWriteError(err)) {
        evictOnWrite(this._mcEngine.store, this._mcEngine.generations, collKey, this._mcEngine.metrics, this._mcEngine.depTargets);
      }
      throw err;
    }
  }

  async renameCollection(from, to, options) {
    const fromKey = `${this.databaseName}.${from}`;
    const toKey = `${this.databaseName}.${to}`;
    if (this._mcEngine) {
      bumpBeforeWrite(this._mcEngine.generations, fromKey);
      bumpBeforeWrite(this._mcEngine.generations, toKey);
    }
    try {
      await super.renameCollection(from, to, options);
      if (this._mcEngine) {
        evictOnWrite(this._mcEngine.store, this._mcEngine.generations, fromKey, this._mcEngine.metrics, this._mcEngine.depTargets);
        evictOnWrite(this._mcEngine.store, this._mcEngine.generations, toKey, this._mcEngine.metrics, this._mcEngine.depTargets);
      }
      return this.collection(to);
    } catch (err) {
      if (this._mcEngine && shouldEvictOnWriteError(err)) {
        evictOnWrite(this._mcEngine.store, this._mcEngine.generations, fromKey, this._mcEngine.metrics, this._mcEngine.depTargets);
        evictOnWrite(this._mcEngine.store, this._mcEngine.generations, toKey, this._mcEngine.metrics, this._mcEngine.depTargets);
      }
      throw err;
    }
  }

  async dropDatabase(options) {
    if (this._mcEngine && this._mcEngine.generations) {
      this._mcEngine.generations.incrementDatabase(this.databaseName);
    }
    const result = await super.dropDatabase(options);
    if (this._mcEngine) evictOnDatabaseWrite(this._mcEngine.store, this._mcEngine.generations, this.databaseName);
    return result;
  }

  async command(command, options) {
    const res = await super.command(command, options);
    if (this._mcEngine && command && typeof command === 'object') {
      const { store, generations, metrics, depTargets } = this._mcEngine;
      if (command.dropDatabase) { evictOnDatabaseWrite(store, generations, this.databaseName); return res; }
      if (typeof command.renameCollection === 'string') {
        evictOnWrite(store, generations, command.renameCollection, metrics, depTargets);
        if (typeof command.to === 'string') evictOnWrite(store, generations, command.to, metrics, depTargets);
        return res;
      }
      for (let i = 0; i < MUTATING_CMD_KEYS.length; i++) {
        const target = command[MUTATING_CMD_KEYS[i]];
        if (typeof target === 'string' && target.length > 0) {
          evictOnWrite(store, generations, `${this.databaseName}.${target}`, metrics, depTargets);
          break;
        }
      }
    }
    return res;
  }
}

// ── ChangeStreamInvalidator ───────────────────────────────────────────────────

const MUTATING_STREAM_OPS = new Set([
  'insert', 'update', 'replace', 'delete', 'drop', 'rename', 'dropDatabase', 'invalidate',
]);
const PERMANENT_STREAM_ERRORS = new Set([40573, 13, 59]);

class ChangeStreamInvalidator {
  constructor({ db, store, generations, metrics, dbName, depTargets = null }) {
    this._db = db;
    this._store = store;
    this._generations = generations;
    this._metrics = metrics;
    this._dbName = dbName || (db && db.databaseName);
    this._depTargets = depTargets;
    this._stream = null;
    this._resumeToken = null;
    this._reconnectTimer = null;
    this._running = false;
    this._backoffMs = 500;
  }

  async start() {
    if (this._running) return;
    this._running = true;
    await this._open();
  }

  async stop() {
    this._running = false;
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    if (this._stream) {
      const s = this._stream;
      this._stream = null;
      try { s.removeAllListeners(); await s.close(); } catch {}
    }
  }

  async _open() {
    if (!this._running) return;
    const options = this._resumeToken ? { resumeAfter: this._resumeToken } : {};
    try {
      this._stream = this._db.watch([], options);
      this._stream.on('change', (event) => { this._backoffMs = 500; this._handleEvent(event); });
      this._stream.on('error', (err) => this._handleError(err));
      this._stream.on('close', () => { if (this._running && this._stream) this._scheduleReconnect(); });
    } catch (err) {
      this._handleError(err);
    }
  }

  _handleEvent(event) {
    if (event._id) this._resumeToken = event._id;
    if (!MUTATING_STREAM_OPS.has(event.operationType)) return;
    if (event.operationType === 'dropDatabase' || event.operationType === 'invalidate') {
      evictOnDatabaseWrite(this._store, this._generations, this._dbName);
      return;
    }
    const ns = event.ns;
    if (ns && ns.coll) {
      evictOnWrite(this._store, this._generations, `${ns.db || this._dbName}.${ns.coll}`, this._metrics, this._depTargets);
    }
    if (event.operationType === 'rename' && event.to && event.to.coll) {
      evictOnWrite(this._store, this._generations, `${event.to.db || this._dbName}.${event.to.coll}`, this._metrics, this._depTargets);
    }
  }

  _handleError(err) {
    if (!this._running) return;
    const msg = (err && err.message) || '';
    const isPermanent = (err && PERMANENT_STREAM_ERRORS.has(err.code)) || /replica set/i.test(msg) || /not supported/i.test(msg);
    console.error('[mongocache] change stream error:', msg);
    if (isPermanent) { this.stop().catch(() => {}); return; }
    this._resumeToken = null;
    evictOnDatabaseWrite(this._store, this._generations, this._dbName);
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (!this._running || this._reconnectTimer) return;
    if (this._stream) {
      const s = this._stream;
      this._stream = null;
      try { s.removeAllListeners(); s.close().catch(() => {}); } catch {}
    }
    const delay = this._backoffMs;
    this._backoffMs = Math.min(this._backoffMs * 2, 30_000);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._running) this._open().catch(() => {});
    }, delay);
  }
}

// ── CachedMongoClient ─────────────────────────────────────────────────────────

class CachedMongoClient extends DriverMongoClient {
  constructor(url, options = {}) {
    const { cache: cacheOptions, ...driverOptions } = options || {};
    const cfg = resolveConfig(cacheOptions);
    super(url, driverOptions);
    this._config = cfg;
    this._changeStreamInvalidators = new Map();
    this._initEngine();
  }

  async connect() {
    await super.connect();
    this._initEngine();
    return this;
  }

  async close(force) {
    for (const cs of this._changeStreamInvalidators.values()) await cs.stop();
    this._changeStreamInvalidators.clear();
    if (this._store) this._store.destroy();
    if (this._inflight) this._inflight.clear();
    if (this._depTargets) this._depTargets.clear();
    return await super.close(force);
  }

  db(dbName, options = {}) {
    const actualDbName = dbName || this.s.options.dbName;
    const cachedDb = new CachedDb(
      this,
      actualDbName,
      Object.assign({}, this.options, options),
      this._engine,
      this._config.cacheScope ?? null
    );

    if (this._config.changeStreams && actualDbName && !this._changeStreamInvalidators.has(actualDbName)) {
      const cs = new ChangeStreamInvalidator({
        db: cachedDb,
        store: this._store,
        generations: this._generations,
        metrics: this._metrics,
        dbName: actualDbName,
        depTargets: this._depTargets,
      });
      this._changeStreamInvalidators.set(actualDbName, cs);
      cs.start().catch((err) => {
        console.error('[mongocache] failed to start change stream for', actualDbName, err && err.message);
      });
    }
    return cachedDb;
  }

  startSession(options) {
    const session = super.startSession(options);
    if (!session || session._mcWrapped) return session;
    session._mcWrapped = true;

    const origCommit = session.commitTransaction.bind(session);
    const origAbort = session.abortTransaction.bind(session);
    const engine = this._engine;

    session.commitTransaction = async (...args) => {
      const res = await origCommit(...args);
      if (session._mcDirtyCollections && session._mcDirtyCollections.size > 0) {
        for (const collKey of session._mcDirtyCollections) {
          evictOnWrite(engine.store, engine.generations, collKey, engine.metrics, engine.depTargets);
        }
        session._mcDirtyCollections.clear();
      }
      return res;
    };

    session.abortTransaction = async (...args) => {
      try { return await origAbort(...args); }
      finally { if (session._mcDirtyCollections) session._mcDirtyCollections.clear(); }
    };
    return session;
  }

  cacheStats() {
    if (!this._metrics) return { enabled: false };
    const st = this._store ? this._store.native.stats() : null;
    return this._metrics.snapshot(st || undefined);
  }

  resetCacheStats() {
    if (this._metrics) this._metrics.reset();
    if (this._store && this._store.native) this._store.native.resetStats();
  }

  clearCache() {
    if (this._store) this._store.clear(true);
    if (this._inflight) this._inflight.clear();
    if (this._depTargets) this._depTargets.clear();
  }

  _initEngine() {
    if (this._engine) return;
    const cfg = this._config;
    this._metrics = cfg.metrics ? new Metrics() : null;
    this._store = new Store({
      maxMemoryBytes: cfg.maxMemoryMb * 1024 * 1024,
      compression: cfg.compression,
      compressMinBytes: cfg.compressMinBytes,
      compressionLevel: cfg.compressionLevel,
      storage: cfg.storage,
      diskPath: cfg.diskPath,
      maxDiskBytes: cfg.maxDiskMb * 1024 * 1024,
      metrics: this._metrics,
    });
    this._inflight = new InFlight();
    this._generations = new Generations(this._store.native);
    this._depTargets = new Map();
    this._engine = {
      store: this._store,
      inflight: this._inflight,
      generations: this._generations,
      config: cfg,
      metrics: this._metrics,
      depTargets: this._depTargets,
    };
  }
}

module.exports = {
  CachedMongoClient,
  CachedDb,
  CachedCollection,
  CachedFindCursor,
  CachedAggregationCursor,
  ChangeStreamInvalidator,
  inspectPipeline,
  extractCallOptions,
};
