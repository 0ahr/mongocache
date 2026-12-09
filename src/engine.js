'use strict';

/**
 * src/engine.js
 *
 * Consolidated caching engine:
 *   - C++20 N-API native addon loader & BSON constructor registration
 *   - Config resolution & validation
 *   - Store (off-heap LRU/TTL), Generations, InFlight, Metrics
 *   - deepClone, canonical key builder, write invalidation, and executeCachedRead
 */

const path = require('path');
const os = require('os');
const { createHash } = require('crypto');
const bson = require('bson');

// ── Native Addon Bridge ───────────────────────────────────────────────────────

let addon = null;
const addonCandidates = [
  path.join(__dirname, '..', 'build', 'Release', 'mongocache.node'),
  path.join(__dirname, '..', 'prebuilds', `${process.platform}-${process.arch}`, 'mongocache.node'),
];
const loadErrors = [];
for (const candidate of addonCandidates) {
  try {
    addon = require(candidate);
    break;
  } catch (err) {
    loadErrors.push(`${candidate}: ${err.message}`);
  }
}
if (!addon) {
  throw new Error(
    `mongocache: native C++20 engine failed to load (${loadErrors.join(' | ')}). ` +
    'Run "node scripts/build-native.js" to compile build/Release/mongocache.node.'
  );
}

const MISS_SENTINEL = Symbol('mongocache.miss');

const JS_REFS = {
  missSentinel: MISS_SENTINEL,
  Map,
  Set,
  RegExp,
  Buffer,
  ObjectProto: Object.prototype,
  mapEntries: (m) => Array.from(m.entries()),
  setValues: (s) => Array.from(s.values()),
  objectCreateNull: () => Object.create(null),
};

const BSON_REFS = {
  ObjectId: bson.ObjectId,
  Long: bson.Long,
  Decimal128: bson.Decimal128,
  Binary: bson.Binary,
  Timestamp: bson.Timestamp,
  BSONRegExp: bson.BSONRegExp,
  Int32: bson.Int32,
  Double: bson.Double,
  MinKey: bson.MinKey,
  MaxKey: bson.MaxKey,
  UUID: bson.UUID,
  Code: bson.Code,
  DBRef: bson.DBRef,
};

let _engineSeq = 0;

function createNativeEngine(opts = {}) {
  const normalized = typeof opts === 'number'
    ? { maxMemoryBytes: opts }
    : (opts || {});
  const storage = normalized.storage || 'memory';
  let diskPath = normalized.diskPath || null;
  let ownsDiskDir = false;
  if (storage !== 'memory' && !diskPath) {
    diskPath = path.join(os.tmpdir(), `mongocache-${process.pid}-${++_engineSeq}`);
    ownsDiskDir = true;
  }

  const engine = addon.createEngine({
    maxMemoryBytes: normalized.maxMemoryBytes ?? 128 * 1024 * 1024,
    compression: normalized.compression || 'none',
    compressMinBytes: normalized.compressMinBytes ?? 512,
    compressionLevel: normalized.compressionLevel ?? 1,
    storage,
    diskPath: diskPath || undefined,
    ownsDiskDir,
    maxDiskBytes: normalized.maxDiskBytes ?? 1024 * 1024 * 1024,
  });
  addon.bindEngineMethods(engine);
  engine.registerRefs(JS_REFS, BSON_REFS);
  return engine;
}

let _utilEngine = null;
function getUtilEngine() {
  if (!_utilEngine) _utilEngine = createNativeEngine(1, 1024 * 1024);
  return _utilEngine;
}

function deepClone(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  return getUtilEngine().deepClone(val);
}

// ── Configuration ─────────────────────────────────────────────────────────────

const VALID_COMPRESSION = new Set(['none', 'lz4', 'zstd']);
const VALID_STORAGE = new Set(['memory', 'disk', 'hybrid']);

const DEFAULTS = {
  enabled: true,
  defaultTtlMs: 30_000,
  maxMemoryMb: 128,
  compression: 'none',
  compressMinBytes: 512,
  compressionLevel: 1,
  storage: 'memory',
  diskPath: null,
  maxDiskMb: 1024,
  changeStreams: false,
  metrics: true,
  clone: true,
  cacheScope: null,
};

function parseBool(val, name) {
  if (val === undefined || val === null) return undefined;
  if (val === 'true' || val === true) return true;
  if (val === 'false' || val === false) return false;
  throw new Error(`mongocache: invalid value for ${name}: ${val} (expected 'true' or 'false')`);
}

function parsePositiveInt(val, name) {
  if (val === undefined || val === null) return undefined;
  const n = Number(val);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`mongocache: invalid value for ${name}: ${val} (expected a positive integer)`);
  }
  return n;
}

function parseNonNegativeInt(val, name) {
  if (val === undefined || val === null) return undefined;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`mongocache: invalid value for ${name}: ${val} (expected a non-negative integer)`);
  }
  return n;
}

function resolveConfig(codeOptions = {}) {
  const env = process.env;
  const fromEnv = {
    enabled: parseBool(env.MONGOCACHE_ENABLED, 'MONGOCACHE_ENABLED'),
    defaultTtlMs: parsePositiveInt(env.MONGOCACHE_DEFAULT_TTL_MS, 'MONGOCACHE_DEFAULT_TTL_MS'),
    maxMemoryMb: parseNonNegativeInt(env.MONGOCACHE_MAX_MEMORY_MB, 'MONGOCACHE_MAX_MEMORY_MB'),
    compression: env.MONGOCACHE_COMPRESSION,
    compressMinBytes: parseNonNegativeInt(env.MONGOCACHE_COMPRESS_MIN_BYTES, 'MONGOCACHE_COMPRESS_MIN_BYTES'),
    compressionLevel: env.MONGOCACHE_COMPRESSION_LEVEL !== undefined ? Number(env.MONGOCACHE_COMPRESSION_LEVEL) : undefined,
    storage: env.MONGOCACHE_STORAGE,
    diskPath: env.MONGOCACHE_DISK_PATH,
    maxDiskMb: parsePositiveInt(env.MONGOCACHE_MAX_DISK_MB, 'MONGOCACHE_MAX_DISK_MB'),
    changeStreams: parseBool(env.MONGOCACHE_CHANGE_STREAMS, 'MONGOCACHE_CHANGE_STREAMS'),
    metrics: parseBool(env.MONGOCACHE_METRICS, 'MONGOCACHE_METRICS'),
  };
  for (const k of Object.keys(fromEnv)) {
    if (fromEnv[k] === undefined) delete fromEnv[k];
  }
  if (codeOptions !== null && typeof codeOptions !== 'object') {
    throw new Error('mongocache: cache option must be an object');
  }

  const merged = Object.assign({}, DEFAULTS, fromEnv, codeOptions);
  if (typeof merged.enabled !== 'boolean') throw new Error('mongocache: enabled must be a boolean');
  if (!Number.isInteger(merged.defaultTtlMs) || merged.defaultTtlMs <= 0) {
    throw new Error('mongocache: defaultTtlMs must be a positive integer');
  }
  if (!VALID_STORAGE.has(merged.storage)) {
    throw new Error(`mongocache: storage must be one of 'memory', 'disk', or 'hybrid' (got ${merged.storage})`);
  }
  if (!VALID_COMPRESSION.has(merged.compression)) {
    throw new Error(`mongocache: compression must be one of 'none', 'lz4', or 'zstd' (got ${merged.compression})`);
  }
  if (!Number.isInteger(merged.compressMinBytes) || merged.compressMinBytes < 0) {
    throw new Error('mongocache: compressMinBytes must be a non-negative integer');
  }
  if (!Number.isInteger(merged.compressionLevel)) {
    throw new Error('mongocache: compressionLevel must be an integer');
  }
  if (merged.storage === 'disk') {
    if (!Number.isInteger(merged.maxMemoryMb) || merged.maxMemoryMb < 0) {
      throw new Error('mongocache: maxMemoryMb must be a non-negative integer');
    }
  } else if (!Number.isInteger(merged.maxMemoryMb) || merged.maxMemoryMb <= 0) {
    throw new Error('mongocache: maxMemoryMb must be a positive integer');
  }
  if (!Number.isInteger(merged.maxDiskMb) || merged.maxDiskMb <= 0) {
    throw new Error('mongocache: maxDiskMb must be a positive integer');
  }
  if (merged.diskPath !== null && merged.diskPath !== undefined && typeof merged.diskPath !== 'string') {
    throw new Error('mongocache: diskPath must be a string or null');
  }
  if (typeof merged.changeStreams !== 'boolean') throw new Error('mongocache: changeStreams must be a boolean');
  if (typeof merged.metrics !== 'boolean') throw new Error('mongocache: metrics must be a boolean');
  if (typeof merged.clone !== 'boolean') throw new Error('mongocache: clone must be a boolean');
  if (merged.cacheScope !== null && merged.cacheScope !== undefined && typeof merged.cacheScope !== 'string') {
    throw new Error('mongocache: cacheScope must be a string or null');
  }
  return merged;
}

// ── Store, Generations, InFlight ──────────────────────────────────────────────

const SIZE_OVERHEAD_PER_ENTRY = 224;

class Store {
  constructor({
    maxMemoryBytes = 128 * 1024 * 1024,
    compression = 'none',
    compressMinBytes = 512,
    compressionLevel = 1,
    storage = 'memory',
    diskPath = null,
    maxDiskBytes = 1024 * 1024 * 1024,
    metrics = null,
  } = {}) {
    this._maxMemoryBytes = maxMemoryBytes;
    this._metrics = metrics;
    this._native = createNativeEngine({
      maxMemoryBytes,
      compression,
      compressMinBytes,
      compressionLevel,
      storage,
      diskPath,
      maxDiskBytes,
    });
  }

  get native() { return this._native; }

  get(key, clone = true) {
    const val = this._native.get(key, clone !== false);
    return val === MISS_SENTINEL ? undefined : { value: val };
  }

  set(key, value, { ttlMs, collection = '', clone = true }) {
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) return false;
    return this._native.set(key, value, ttlMs, collection || '', clone !== false);
  }

  evictCollection(collectionKey) { return this._native.evictCollection(collectionKey); }
  evictDatabase(dbName) { return dbName ? this._native.evictDatabase(dbName) : 0; }
  evictKey(key) { return this._native.evictKey(key); }
  clear(bumpGenerations = true) { this._native.clear(bumpGenerations); }
  destroy() { if (this._native && typeof this._native.destroy === 'function') this._native.destroy(); }
  get entryCount() { return this._native.stats().entryCount; }
  get ramEntryCount() { return this._native.stats().ramEntryCount; }
  get diskEntryCount() { return this._native.stats().diskEntryCount; }
  get estimatedMemoryBytes() { return this._native.stats().estimatedMemoryBytes; }
  get diskBytes() { return this._native.stats().diskBytes; }
  get diskFileBytes() { return this._native.stats().diskFileBytes; }
  nativeEvictions() { return this._native.stats().evictions; }
}

function estimateSize(val, seen = null) {
  if (val === null || val === undefined) return 8;
  const type = typeof val;
  if (type === 'boolean' || type === 'number' || type === 'bigint') return 8;
  if (type === 'string') return val.length * 2 + 24;
  if (type !== 'object') return 32;

  if (!seen) seen = new Set();
  if (seen.has(val)) return 8;
  seen.add(val);

  if (Buffer.isBuffer(val) || ArrayBuffer.isView(val) || val instanceof ArrayBuffer) {
    return val.byteLength + 32;
  }
  if (val._bsontype) {
    return val._bsontype === 'Binary' ? (val.position ?? val.buffer?.byteLength ?? 0) + 48 : 48;
  }
  if (val instanceof Date) return 32;
  if (val instanceof RegExp) return 32 + val.source.length * 2;
  if (Array.isArray(val)) {
    let size = 32;
    for (let i = 0; i < val.length; i++) size += estimateSize(val[i], seen);
    return size;
  }
  if (val instanceof Map) {
    let size = 64;
    for (const [k, v] of val.entries()) size += estimateSize(k, seen) + estimateSize(v, seen);
    return size;
  }
  if (val instanceof Set) {
    let size = 48;
    for (const v of val.values()) size += estimateSize(v, seen);
    return size;
  }
  let size = 56;
  const keys = Object.keys(val);
  for (let i = 0; i < keys.length; i++) {
    size += keys[i].length * 2 + 8 + estimateSize(val[keys[i]], seen);
  }
  return size;
}

class Generations {
  constructor(nativeEngine = null) {
    this._native = nativeEngine;
    this._globalGen = 0;
    this._dbGen = new Map();
    this._collGen = new Map();
  }

  get(key, dbName = null) {
    const db = dbName ?? (key && key.includes('.') ? key.slice(0, key.indexOf('.')) : '');
    if (this._native) return this._native.getGeneration(db, key);
    return this._globalGen + (this._dbGen.get(db) ?? 0) + (this._collGen.get(key) ?? 0);
  }

  getQuery(dbName, collKey, op, filter, options) {
    if (this._native) return this._native.getQueryGeneration(dbName, collKey, op, filter, options);
    return this.get(collKey, dbName);
  }

  increment(key) {
    if (this._native) return this._native.bumpCollection(key);
    const next = (this._collGen.get(key) ?? 0) + 1;
    this._collGen.set(key, next);
    return next;
  }

  incrementDatabase(dbName) {
    if (!dbName) return 0;
    if (this._native) return this._native.bumpDatabase(dbName);
    const next = (this._dbGen.get(dbName) ?? 0) + 1;
    this._dbGen.set(dbName, next);
    return next;
  }

  incrementGlobal() {
    if (this._native) { this._native.clear(true); return; }
    return ++this._globalGen;
  }

  reset(key) { this._collGen.delete(key); }
  clear() { this._globalGen = 0; this._dbGen.clear(); this._collGen.clear(); }
}

class InFlight {
  constructor() { this._map = new Map(); }
  has(key) { return this._map.has(key); }
  get(key) { return this._map.get(key); }
  get size() { return this._map.size; }
  clear() { this._map.clear(); }

  dedupe(key, queryFn, metrics = null) {
    const existing = this._map.get(key);
    if (existing) {
      if (metrics) metrics.inflight();
      return existing;
    }
    const promise = (async () => {
      try { return await queryFn(); }
      finally { if (this._map.get(key) === promise) this._map.delete(key); }
    })();
    this._map.set(key, promise);
    return promise;
  }

  async dedupeWithRole(key, queryFn, metrics = null) {
    const existing = this._map.get(key);
    if (existing) {
      if (metrics) metrics.inflight();
      return { result: await existing, isLeader: false };
    }
    const promise = (async () => {
      try { return await queryFn(); }
      finally { if (this._map.get(key) === promise) this._map.delete(key); }
    })();
    this._map.set(key, promise);
    return { result: await promise, isLeader: true };
  }
}

// ── Metrics ───────────────────────────────────────────────────────────────────

class Metrics {
  constructor() {
    this._maxSamples = 1_000;
    this._hitLatencies = new Float64Array(this._maxSamples);
    this._missLatencies = new Float64Array(this._maxSamples);
    this._byCollection = new Map();
    this.reset();
  }

  hit(collection) { this._hits++; this._bumpCollection(collection, 'hits'); }
  miss(collection) { this._misses++; this._bumpCollection(collection, 'misses'); }
  bypass() { this._bypasses++; }
  error() { this._errors++; }
  inflight() { this._inflight++; }
  evict(cause) { this._evictions[cause] = (this._evictions[cause] || 0) + 1; }

  startTimer() {
    const start = performance.now();
    return {
      end: (kind) => {
        const ms = performance.now() - start;
        if (kind === 'hit') {
          this._hitLatencies[this._hitLatIdx] = ms;
          this._hitLatIdx = (this._hitLatIdx + 1) % this._maxSamples;
          if (this._hitLatCount < this._maxSamples) this._hitLatCount++;
        } else if (kind === 'miss') {
          this._missLatencies[this._missLatIdx] = ms;
          this._missLatIdx = (this._missLatIdx + 1) % this._maxSamples;
          if (this._missLatCount < this._maxSamples) this._missLatCount++;
        }
      },
    };
  }

  snapshot(storeInfo = {}) {
    const total = this._hits + this._misses;
    const nativeEv = storeInfo.evictions || {};
    return {
      hits: this._hits,
      misses: this._misses,
      bypasses: this._bypasses,
      errors: this._errors,
      hitRate: total > 0 ? roundMetric(this._hits / total) : null,
      evictions: {
        write: this._evictions.write + (nativeEv.write || 0),
        ttl: this._evictions.ttl + (nativeEv.ttl || 0),
        lru: this._evictions.lru + (nativeEv.lru || 0),
        memory: this._evictions.memory + (nativeEv.memory || 0),
        disk: this._evictions.disk + (nativeEv.disk || 0),
        generation: this._evictions.generation + (nativeEv.generation || 0),
      },
      inflightDeduplications: this._inflight,
      latency: {
        hit: computeStats(this._hitLatencies, this._hitLatCount),
        miss: computeStats(this._missLatencies, this._missLatCount),
      },
      byCollection: Object.fromEntries(
        Array.from(this._byCollection.entries()).map(([k, v]) => [k, { ...v }])
      ),
      store: {
        entryCount: storeInfo.entryCount ?? 0,
        ramEntryCount: storeInfo.ramEntryCount ?? storeInfo.entryCount ?? 0,
        diskEntryCount: storeInfo.diskEntryCount ?? 0,
        estimatedMemoryBytes: storeInfo.estimatedMemoryBytes ?? 0,
        diskBytes: storeInfo.diskBytes ?? 0,
        diskFileBytes: storeInfo.diskFileBytes ?? 0,
      },
    };
  }

  reset() {
    this._hits = 0;
    this._misses = 0;
    this._bypasses = 0;
    this._errors = 0;
    this._inflight = 0;
    this._evictions = { write: 0, ttl: 0, lru: 0, memory: 0, disk: 0, generation: 0 };
    this._byCollection.clear();
    this._hitLatCount = 0;
    this._hitLatIdx = 0;
    this._missLatCount = 0;
    this._missLatIdx = 0;
  }

  _bumpCollection(collection, field) {
    if (!collection) return;
    let entry = this._byCollection.get(collection);
    if (!entry) { entry = { hits: 0, misses: 0 }; this._byCollection.set(collection, entry); }
    entry[field]++;
  }
}

function computeStats(buf, count) {
  if (!count) return { count: 0, mean: null, p50: null, p95: null, p99: null };
  const sorted = buf.subarray(0, count).slice().sort();
  let sum = 0;
  for (let i = 0; i < count; i++) sum += sorted[i];
  const pct = (p) => sorted[Math.min(Math.floor(sorted.length * p), sorted.length - 1)];
  return {
    count,
    mean: roundMetric(sum / count),
    p50: roundMetric(pct(0.5)),
    p95: roundMetric(pct(0.95)),
    p99: roundMetric(pct(0.99)),
  };
}

function roundMetric(n) { return Math.round(n * 1000) / 1000; }

// ── Keys & Router Helpers ─────────────────────────────────────────────────────

const RESULT_AFFECTING_OPTIONS = new Set([
  'allowDiskUse', 'awaitData', 'bsonRegExp', 'collation', 'enableUtf8Validation',
  'explain', 'fieldsAsRaw', 'hint', 'ignoreUndefined', 'let', 'limit', 'max',
  'maxAwaitTimeMS', 'maxTimeMS', 'min', 'noCursorTimeout', 'oplogReplay',
  'projection', 'promoteBuffers', 'promoteLongs', 'promoteValues', 'raw',
  'readConcern', 'readPreference', 'returnKey', 'serializeFunctions',
  'showRecordId', 'singleBatch', 'skip', 'sort', 'tailable', 'useBigInt64',
]);

function canonicalize(val, seen = null) {
  if (val === null) return null;
  if (val === undefined) return { $mcType: 'undefined' };
  const t = typeof val;
  if (t === 'function') return { $mcType: 'fn', src: val.toString() };
  if (t === 'bigint') return { $mcType: 'bigint', val: val.toString() };
  if (t !== 'object') return val;

  if (!seen) seen = [];
  const idx = seen.indexOf(val);
  if (idx !== -1) return { $mcType: 'circular', idx };

  if (typeof val._bsontype === 'string') {
    if (val._bsontype === 'Binary') {
      const len = val.position ?? val.buffer?.byteLength ?? 0;
      return { $mcType: 'Binary', sub: val.sub_type, data: Buffer.from(val.buffer.subarray(0, len)).toString('base64') };
    }
    return val;
  }
  if (val instanceof Date || val instanceof RegExp || Buffer.isBuffer(val)) return val;
  if (ArrayBuffer.isView(val)) {
    return { $mcType: val.constructor.name, data: Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('base64') };
  }

  seen.push(val);
  try {
    if (Array.isArray(val)) return val.map((item) => canonicalize(item, seen));
    if (val instanceof Map) {
      return { $mcType: 'Map', entries: Array.from(val.entries()).map(([k, v]) => [canonicalize(k, seen), canonicalize(v, seen)]) };
    }
    if (val instanceof Set) {
      return { $mcType: 'Set', values: Array.from(val.values()).map((v) => canonicalize(v, seen)) };
    }
    const sorted = {};
    const keys = Object.keys(val).sort();
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const next = canonicalize(val[k], seen);
      if (k === '__proto__') {
        Object.defineProperty(sorted, k, { value: next, enumerable: true, configurable: true, writable: true });
      } else {
        sorted[k] = next;
      }
    }
    return sorted;
  } finally {
    seen.pop();
  }
}

function pickResultOptions(options) {
  if (!options || typeof options !== 'object') return {};
  const out = {};
  for (const k of Object.keys(options)) {
    if (RESULT_AFFECTING_OPTIONS.has(k) && options[k] !== undefined) out[k] = options[k];
  }
  return out;
}

function buildKey({ db, collection, op, filter = {}, options = {}, scope = null }) {
  const descriptor = { db, collection, op, filter: canonicalize(filter), options: canonicalize(pickResultOptions(options)) };
  if (scope !== null && scope !== undefined) descriptor.scope = scope;
  const canonical = bson.EJSON.stringify(descriptor, { relaxed: false });
  return { key: createHash('sha256').update(canonical).digest('hex'), canonical };
}

function buildCursorKey(cursorState, scope = null) {
  return buildKey({
    db: cursorState.db,
    collection: cursorState.collection,
    op: 'find',
    filter: cursorState.filter,
    options: pickResultOptions(cursorState),
    scope,
  });
}

const CACHEABLE_READS = new Set(['findOne', 'countDocuments', 'estimatedDocumentCount', 'distinct']);
const WRITES = new Set([
  'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne',
  'deleteOne', 'deleteMany', 'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'bulkWrite',
]);
const SCHEMA_MUTATING = new Set([
  'createIndex', 'createIndexes', 'dropIndex', 'dropIndexes', 'drop', 'rename',
  'createSearchIndex', 'createSearchIndexes', 'updateSearchIndex', 'dropSearchIndex',
]);
const SCHEMA_READ = new Set(['listIndexes', 'indexes', 'indexExists', 'indexInformation', 'listSearchIndexes']);
const PASSTHROUGH = new Set(['watch', 'initializeOrderedBulkOp', 'initializeUnorderedBulkOp', 'options', 'isCapped']);
const AGGREGATE_WRITE_STAGES = new Set(['$out', '$merge']);

function classify(method, args = []) {
  if (method === 'find') return 'find';
  if (method === 'aggregate') {
    const pipeline = Array.isArray(args[0]) ? args[0] : [];
    for (let i = 0; i < pipeline.length; i++) {
      const stage = pipeline[i];
      if (stage && typeof stage === 'object' && Object.keys(stage).some((k) => AGGREGATE_WRITE_STAGES.has(k))) {
        return 'write';
      }
    }
    return 'cacheable_read';
  }
  if (CACHEABLE_READS.has(method)) return 'cacheable_read';
  if (WRITES.has(method)) return 'write';
  if (SCHEMA_MUTATING.has(method)) return 'schema_mutating';
  if (SCHEMA_READ.has(method)) return 'schema_read';
  if (PASSTHROUGH.has(method)) return 'passthrough';
  return 'passthrough';
}

// ── Write Invalidation & Read Pipeline ────────────────────────────────────────

function bumpBeforeWrite(generations, collectionKey) {
  if (generations) generations.increment(collectionKey);
}

function evictOnWrite(store, generations, collectionKey, metrics = null, depTargets = null, pointTarget = null) {
  const visited = new Set();
  const evictFull = (key) => {
    if (!key || visited.has(key)) return;
    visited.add(key);
    if (store) {
      const count = store.evictCollection(key, 'write');
      if (metrics && !store.native && count > 0) {
        for (let i = 0; i < count; i++) metrics.evict('write');
      }
    }
    if (generations) generations.increment(key);
    if (depTargets) {
      const dependents = depTargets.get(key);
      if (dependents && dependents.size > 0) {
        for (const depKey of Array.from(dependents)) evictFull(depKey);
        depTargets.delete(key);
      }
    }
  };

  if (pointTarget && store && store.native) {
    visited.add(collectionKey);
    store.native.invalidateWrite(collectionKey, pointTarget.target, Boolean(pointTarget.isRawId));
    if (depTargets) {
      const dependents = depTargets.get(collectionKey);
      if (dependents && dependents.size > 0) {
        for (const depKey of Array.from(dependents)) evictFull(depKey);
        depTargets.delete(collectionKey);
      }
    }
    return;
  }

  evictFull(collectionKey);
}

function evictOnDatabaseWrite(store, generations, dbName) {
  if (!dbName) return;
  if (store) store.evictDatabase(dbName, 'write');
  if (generations && typeof generations.incrementDatabase === 'function') {
    generations.incrementDatabase(dbName);
  }
}

function shouldEvictOnWriteError(err) {
  if (!err) return false;
  const r = err.result || err;
  if ((r.insertedCount || 0) > 0 || (r.modifiedCount || 0) > 0 || (r.upsertedCount || 0) > 0 || (r.deletedCount || 0) > 0) {
    return true;
  }
  const name = err.name || '';
  return name === 'MongoNetworkError' || name === 'MongoNetworkTimeoutError' ||
         name === 'MongoOperationTimeoutError' || name === 'MongoWriteConcernError';
}

async function executeCachedRead({
  engine,
  collKey,
  collName,
  cacheKey = null,
  keyParams = null,
  callOptions = {},
  extraDependencies = null,
  driverCall,
}) {
  const { store, inflight, generations, config, metrics, depTargets } = engine;

  const bypass = callOptions ? callOptions.cache === false : false;
  const hasSession = Boolean(
    (callOptions && callOptions.session) ||
    (keyParams && keyParams.options && keyParams.options.session) ||
    (keyParams && keyParams.cursorState && keyParams.cursorState.session)
  );

  if (bypass || !config.enabled || hasSession) {
    if (metrics && bypass) metrics.bypass();
    try { return await driverCall(); }
    catch (err) { if (metrics) metrics.error(); throw err; }
  }

  let ttlMs = config.defaultTtlMs;
  let shouldClone = config.clone !== false;
  if (callOptions) {
    if (callOptions.cacheTtlMs !== undefined) {
      ttlMs = callOptions.cacheTtlMs;
      if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new Error(`mongocache: cacheTtlMs must be a positive finite number (got ${ttlMs})`);
      }
    }
    if (callOptions.clone !== undefined) {
      shouldClone = callOptions.clone !== false;
    }
  }
  const native = store && store.native ? store.native : null;
  const timer = metrics ? metrics.startTimer() : null;

  let dbName = '', cName = collName, opName = 'findOne', filterArg = null, optionsArg = null, scopeArg = null;
  if (!cacheKey && keyParams) {
    if (keyParams.isCursor) {
      const cs = keyParams.cursorState;
      dbName = cs.db; cName = cs.collection; opName = 'find';
      filterArg = cs.filter; optionsArg = cs; scopeArg = keyParams.scope;
    } else {
      dbName = keyParams.db; cName = keyParams.collection; opName = keyParams.op;
      filterArg = keyParams.filter; optionsArg = keyParams.options; scopeArg = keyParams.scope;
    }
  } else if (collKey && collKey.includes('.')) {
    dbName = collKey.slice(0, collKey.indexOf('.'));
  }

  if (native && !cacheKey && keyParams) {
    const hitVal = native.getQuery(dbName, cName, opName, filterArg, optionsArg, scopeArg, shouldClone);
    if (hitVal !== MISS_SENTINEL) {
      if (metrics) { metrics.hit(collName); timer.end('hit'); }
      return hitVal;
    }
  } else {
    const strKey = cacheKey || (keyParams.isCursor
      ? buildCursorKey(keyParams.cursorState, keyParams.scope).key
      : buildKey(keyParams).key);
    const cached = store.get(strKey, shouldClone);
    if (cached) {
      if (metrics) { metrics.hit(collName); timer.end('hit'); }
      return native ? cached.value : (shouldClone ? deepClone(cached.value) : cached.value);
    }
  }

  const genBefore = (!cacheKey && keyParams && typeof generations.getQuery === 'function')
    ? generations.getQuery(dbName, collKey, opName, filterArg, optionsArg)
    : generations.get(collKey, dbName);
  const hashKey =
    cacheKey ||
    (native && keyParams ? native.hashQuery(dbName, cName, opName, filterArg, optionsArg, scopeArg) : null) ||
    (keyParams.isCursor ? buildCursorKey(keyParams.cursorState, keyParams.scope).key : buildKey(keyParams).key);

  let result, isLeader;
  try {
    ({ result, isLeader } = await inflight.dedupeWithRole(`${hashKey}:${genBefore}`, driverCall, metrics));
  } catch (err) {
    if (metrics) metrics.error();
    throw err;
  }

  if (isLeader) {
    if (metrics) { metrics.miss(collName); if (timer) timer.end('miss'); }
    const genAfter = (!cacheKey && keyParams && typeof generations.getQuery === 'function')
      ? generations.getQuery(dbName, collKey, opName, filterArg, optionsArg)
      : generations.get(collKey, dbName);
    if (genBefore === genAfter) {
      if (extraDependencies && extraDependencies.length > 0 && depTargets) {
        for (let i = 0; i < extraDependencies.length; i++) {
          const dep = extraDependencies[i];
          if (!dep || dep === collKey) continue;
          let set = depTargets.get(dep);
          if (!set) { set = new Set(); depTargets.set(dep, set); }
          set.add(collKey);
        }
      }
      if (native && !cacheKey && keyParams) {
        native.setQuery(dbName, cName, opName, filterArg, optionsArg, scopeArg, result, ttlMs, shouldClone);
      } else {
        store.set(hashKey, native ? result : (shouldClone ? deepClone(result) : result), {
          ttlMs, collection: collKey, clone: shouldClone,
        });
      }
    } else if (native) {
      native.recordGenEviction();
    } else if (metrics) {
      metrics.evict('generation');
    }
    return result;
  }

  return shouldClone ? deepClone(result) : result;
}

module.exports = {
  addon,
  MISS_SENTINEL,
  createNativeEngine,
  deepClone,
  DEFAULTS,
  resolveConfig,
  Store,
  estimateSize,
  SIZE_OVERHEAD_PER_ENTRY,
  Generations,
  InFlight,
  Metrics,
  buildKey,
  buildCursorKey,
  canonicalize,
  pickResultOptions,
  RESULT_AFFECTING_OPTIONS,
  classify,
  CACHEABLE_READS,
  WRITES,
  SCHEMA_MUTATING,
  SCHEMA_READ,
  PASSTHROUGH,
  AGGREGATE_WRITE_STAGES,
  bumpBeforeWrite,
  evictOnWrite,
  evictOnDatabaseWrite,
  shouldEvictOnWriteError,
  executeCachedRead,
};
