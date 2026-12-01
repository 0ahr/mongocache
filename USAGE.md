# mongocache User Guide

`mongocache` is a high-performance, drop-in caching layer for the official MongoDB Node.js driver (`mongodb`). It requires changing only **one import line** in your application. Read operations are served directly from an in-process cache in microseconds, while write operations go straight to MongoDB and automatically evict affected cache entries.

---

## Table of Contents

1. [Installation](#1-installation)
2. [Quick Start](#2-quick-start)
3. [Configuration](#3-configuration)
   - [Constructor Options](#31-constructor-options)
   - [Environment Variables](#32-environment-variables)
4. [Supported Operations](#4-supported-operations)
   - [Cacheable Reads](#41-cacheable-reads)
   - [Cursor Operations & Materialization](#42-cursor-operations--materialization)
   - [Aggregation Pipelines](#43-aggregation-pipelines)
   - [Write Operations & Invalidation](#44-write-operations--invalidation)
   - [Schema & Index Operations](#45-schema--index-operations)
   - [Pass-through Methods](#46-pass-through-methods)
5. [Per-Call Options](#5-per-call-options)
   - [Cache Bypass (`cache: false`)](#51-cache-bypass-cache-false)
   - [Custom TTL (`cacheTtlMs`)](#52-custom-ttl-cachettlms)
   - [User Scoping (`cacheScope`)](#53-user-scoping-cachescope)
   - [Zero-Copy Performance (`clone: false`)](#54-zero-copy-performance-clone-false)
6. [Architecture & Safety Nets](#6-architecture--safety-nets)
   - [Stampede (Thundering-Herd) Protection](#61-stampede-thundering-herd-protection)
   - [Generation Counter (Write-During-Read Race Protection)](#62-generation-counter-write-during-read-race-protection)
   - [Deterministic EJSON Key Canonicalization](#63-deterministic-ejson-key-canonicalization)
   - [LRU & Memory Budgets](#64-lru--memory-budgets)
7. [Observability & Metrics](#7-observability--metrics)
8. [Multi-Writer Setups with Change Streams](#8-multi-writer-setups-with-change-streams)
9. [Deployment](#9-deployment)
   - [VPS / PM2](#91-vps--pm2)
   - [Docker](#92-docker)
   - [Pterodactyl Panel](#93-pterodactyl-panel)
10. [Testing & Benchmarking](#10-testing--benchmarking)

---

## 1. Installation

Install `mongocache` via npm:

```bash
npm install mongocache
```

Peer dependency: `mongodb >= 6.0.0` (already resolved automatically). Pure JavaScript, zero native compile steps.

---

## 2. Quick Start

To switch an existing application to `mongocache`, change only the import statement:

```javascript
// Before:
// const { MongoClient } = require('mongodb');

// After (only this line changes):
const { MongoClient } = require('mongocache');

async function main() {
  const client = new MongoClient(process.env.MONGO_URI, {
    cache: {
      maxEntries: 10_000,
      defaultTtlMs: 30_000, // 30 seconds
      maxMemoryMb: 128,
    },
  });

  await client.connect();

  const db = client.db('shop');
  const products = db.collection('products');

  // 1. First read: Misses cache -> queries MongoDB -> caches result
  const product = await products.findOne({ sku: 'A100' });

  // 2. Subsequent read: Hits cache -> served from memory in ~0.008ms!
  const cachedProduct = await products.findOne({ sku: 'A100' });

  // 3. Write: Updates MongoDB -> automatically evicts 'products' cache entries
  await products.updateOne({ sku: 'A100' }, { $set: { price: 29.99 } });

  // 4. Next read: Automatically fetches fresh data from MongoDB
  const freshProduct = await products.findOne({ sku: 'A100' });
}
```

Static `MongoClient.connect(...)` is also fully supported:

```javascript
const { MongoClient } = require('mongocache');
const client = await MongoClient.connect(process.env.MONGO_URI);
```

---

## 3. Configuration

`mongocache` works with zero configuration using safe defaults, or can be customized via options or environment variables. Code-level options take precedence over environment variables.

### 3.1 Constructor Options

Pass a `cache` configuration object in the `MongoClient` options:

```javascript
const client = new MongoClient(uri, {
  // Standard driver options are passed untouched:
  serverSelectionTimeoutMS: 5000,

  // mongocache configuration:
  cache: {
    enabled: true,           // Toggle caching globally (default: true)
    defaultTtlMs: 30_000,     // Default time-to-live in ms (default: 30000)
    maxEntries: 10_000,       // Max items in LRU store (default: 10000)
    maxMemoryMb: 128,         // Memory budget in MB (default: 128)
    changeStreams: false,     // Multi-process change stream sync (default: false)
    metrics: true,            // Observability counters and timings (default: true)
    clone: true,              // Deep clone on cache hit for safety (default: true)
  },
});
```

### 3.2 Environment Variables

Useful for containerized environments (Docker, Kubernetes, PM2, Pterodactyl):

| Variable | Type | Default | Description |
|---|---|---|---|
| `MONGO_URI` | string | `required` | MongoDB connection string |
| `MONGOCACHE_ENABLED` | boolean | `true` | Enable or disable caching |
| `MONGOCACHE_DEFAULT_TTL_MS`| integer | `30000` | Default TTL in milliseconds |
| `MONGOCACHE_MAX_ENTRIES` | integer | `10000` | Max entries in LRU cache |
| `MONGOCACHE_MAX_MEMORY_MB` | integer | `128` | Heap memory budget in MB |
| `MONGOCACHE_CHANGE_STREAMS`| boolean | `false` | Enable change stream eviction |
| `MONGOCACHE_METRICS` | boolean | `true` | Track cache hit/miss/latency metrics|

---

## 4. Supported Operations

### 4.1 Cacheable Reads
These methods query the local in-process cache first. On a cache miss, MongoDB is queried, the result is cached, and then returned.

- `collection.findOne(filter, options)`
- `collection.countDocuments(filter, options)`
- `collection.estimatedDocumentCount(options)`
- `collection.distinct(key, filter, options)`
- `collection.find(filter, options)` (cached when materialized)
- `collection.aggregate(pipeline, options)` (read-only pipelines)

### 4.2 Cursor Operations & Materialization
`collection.find(...)` returns a `CachedCursor` that supports all standard chaining methods:

```javascript
const docs = await users.find({ active: true })
  .sort({ createdAt: -1 })
  .skip(10)
  .limit(20)
  .project({ password: 0 })
  .batchSize(100)
  .toArray(); // Cached at materialization point
```

- **Materialized execution (`toArray()`):** Builds a deterministic cache key from the filter and all chained options. Subsequent calls with identical queries return in microseconds.
- **Streaming consumption (`next()`, `hasNext()`, `forEach()`, `for await`):** Transparently passed through to MongoDB without caching.

### 4.3 Aggregation Pipelines
`collection.aggregate(pipeline, options)` automatically detects whether the pipeline reads or writes:

- **Read-Only Pipelines:** Intercepted at `.toArray()` and cached in memory.
  ```javascript
  const salesSummary = await orders.aggregate([
    { $match: { status: 'completed' } },
    { $group: { _id: '$customerId', total: { $sum: '$amount' } } },
    { $sort: { total: -1 } },
  ]).toArray(); // Cached!
  ```
- **Write Pipelines (`$out` or `$merge`):** Automatically recognized as writes. The aggregation executes on MongoDB, then evicts both the source collection and the target output collection from cache.

### 4.4 Write Operations & Invalidation
Writes always run synchronously against MongoDB first. **Only after MongoDB confirms success** is the affected collection's cache evicted.

- `insertOne()`, `insertMany()`
- `updateOne()`, `updateMany()`, `replaceOne()`
- `deleteOne()`, `deleteMany()`
- `findOneAndUpdate()`, `findOneAndReplace()`, `findOneAndDelete()`
- `bulkWrite()`

> **Safe Mutation:** Document fields (even if named `cache` or `clone`) are never mutated or stripped when writing to MongoDB.

### 4.5 Schema & Index Operations
Schema-mutating methods pass through to MongoDB and evict the collection's cache:
- Collection-level: `col.createIndex()`, `col.createIndexes()`, `col.dropIndex()`, `col.dropIndexes()`, `col.drop()`, `col.rename()`
- Database-level: `db.dropCollection()`, `db.renameCollection()`, `db.dropDatabase()`
- Atlas Search indexes: `col.createSearchIndex()`, `col.updateSearchIndex()`, `col.dropSearchIndex()`

Read-only index inspections (`listIndexes()`, `indexes()`, `indexExists()`, `indexInformation()`) pass through without eviction.

### 4.6 Pass-through Methods
Methods with special transactional or streaming semantics bypass caching:
- `watch()` (Change Streams)
- `initializeOrderedBulkOp()`, `initializeUnorderedBulkOp()`
- Database admin commands (`db.command()`, `db.stats()`, `db.listCollections()`)
- Any call with an active `session` option

---

## 5. Per-Call Options

You can control caching behavior on a per-query basis by adding options to the read call. These options are stripped before reaching the underlying MongoDB driver.

### 5.1 Cache Bypass (`cache: false`)
When an immediate, ground-truth read from MongoDB is needed (such as checking balances, authentication, or passwords):

```javascript
const user = await users.findOne({ id: 5 }, { cache: false });
const list = await users.find({ role: 'admin' }, { cache: false }).toArray();
```

### 5.2 Custom TTL (`cacheTtlMs`)
Override the global default TTL for a specific query:

```javascript
// Cache this fast-moving metric for only 3 seconds
const stats = await metrics.findOne({ type: 'live' }, { cacheTtlMs: 3_000 });
```

### 5.3 User Scoping (`cacheScope`)
By default, identical queries across the process share cached results. If a query's result depends on who is asking, pass a `cacheScope`:

```javascript
// User A and User B will each get their own isolated cache entry
const profileA = await profiles.findOne({ active: true }, { cacheScope: 'user_123' });
const profileB = await profiles.findOne({ active: true }, { cacheScope: 'user_456' });
```

### 5.4 Zero-Copy Performance (`clone: false`)
To prevent accidental mutation of the cache, `mongocache` deep-clones returned objects on hit by default. If your application treats results as read-only and never mutates them, pass `{ clone: false }` for sub-microsecond performance on large payloads:

```javascript
const largeCatalog = await products.findOne({ id: 'catalog' }, { clone: false });
```

---

## 6. Architecture & Safety Nets

### 6.1 Stampede (Thundering-Herd) Protection
When a cache entry expires or on a cold start, dozens of simultaneous queries for the same key would ordinarily hammer MongoDB at once.
`mongocache` features built-in in-flight deduplication:
1. The first caller initiates the MongoDB query and registers a Promise.
2. Concurrent callers awaiting the same key join and await the active Promise.
3. When MongoDB responds, the single result resolves for all callers simultaneously.

### 6.2 Generation Counter (Write-During-Read Race Protection)
Consider this race condition:
1. Thread A misses the cache and begins reading document `X` from MongoDB.
2. Thread B writes an update to document `X` and evicts the cache.
3. Thread A finishes its slow read with old data and attempts to cache it.

`mongocache` solves this with per-collection **generation numbers**:
- Before starting a database query, the reader records the collection's generation.
- Every write increments the generation counter.
- When the read completes, it stores its result **only if the generation number has not changed**. If a write intervened, the stale read is immediately discarded.

### 6.3 Deterministic EJSON Key Canonicalization
- **Key Sorting:** Object properties `{ a: 1, b: 2 }` and `{ b: 2, a: 1 }` are sorted recursively so they produce identical keys.
- **BSON Type Preservation:** Serialized using Extended JSON (EJSON). A filter `{ id: 5 }` (number) and `{ id: "5" }` (string) produce distinct cache keys. BSON `ObjectId`, `Date`, `Decimal128`, `Long`, and `RegExp` instances are fully preserved.
- **SHA-256 Hashing:** Canonical representations are hashed into a fixed-length 64-character hex key for $O(1)$ map lookups.

### 6.4 Inverted Collection Index & O(K) Invalidation
Instead of linearly scanning all cache entries on every write ($O(N)$ overhead), `Store` maintains an inverted index mapping each collection key to its set of active cache keys (`Map<collKey, Set<key>>`). Write-triggered eviction executes in $O(K)$ time (where $K$ is the number of keys belonging to the written collection), leaving other collections untouched without iteration.

### 6.5 LRU & Memory Budgets
Entries are stored in a JavaScript `Map` maintaining access order. When `maxEntries` or `maxMemoryMb` is reached, least recently used items are evicted first.

---

## 7. Observability & Metrics

Read live metrics at any point using `client.cacheStats()`:

```javascript
const stats = client.cacheStats();
console.log(stats);
```

Sample output:
```json
{
  "hits": 2646,
  "misses": 113,
  "bypasses": 4,
  "errors": 0,
  "hitRate": 0.959,
  "evictions": {
    "write": 14,
    "ttl": 2,
    "lru": 0,
    "memory": 0,
    "generation": 0
  },
  "inflightDeduplications": 48,
  "latency": {
    "hit": { "count": 2646, "mean": 0.008, "p50": 0.009, "p95": 0.010, "p99": 0.018 },
    "miss": { "count": 113, "mean": 0.221, "p50": 0.204, "p95": 0.291, "p99": 0.464 }
  },
  "byCollection": {
    "products": { "hits": 2400, "misses": 80 }
  },
  "store": {
    "entryCount": 3,
    "estimatedMemoryBytes": 71475
  }
}
```

To reset metrics counters or clear the in-memory cache:
```javascript
client.resetCacheStats(); // Resets counters and latency histograms
client.clearCache();      // Clears all in-memory entries immediately
```

---

## 8. Multi-Writer Setups with Change Streams

When multiple microservices or background workers write to MongoDB directly without going through this process, enable change-stream invalidation:

```javascript
const client = new MongoClient(uri, {
  cache: {
    changeStreams: true, // Listens to MongoDB oplog for write events
  },
});
```
*Note: Requires a MongoDB replica set (all MongoDB Atlas clusters qualify).*

When an `insert`, `update`, `replace`, `delete`, `drop`, or `rename` event occurs anywhere in the database, `mongocache` catches the event and immediately evicts that collection's cache.

---

## 9. Deployment

### 9.1 VPS / PM2
In a PM2 cluster or VPS setup, each Node.js process manages its own in-process cache:
```bash
pm2 start app.js -i max --name "my-app"
```
Each worker handles its own cache hits in zero network hops.

### 9.2 Docker
```dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV MONGOCACHE_DEFAULT_TTL_MS=30000
ENV MONGOCACHE_MAX_MEMORY_MB=128
CMD ["node", "app.js"]
```

### 9.3 Pterodactyl Panel
1. Select the official Node.js egg.
2. In the Startup tab or Configuration panel, set your environment variables:
   - `MONGO_URI`: `mongodb+srv://...`
   - `MONGOCACHE_MAX_MEMORY_MB`: Set conservatively (e.g. 50-60% of your container's RAM limit).
3. Start the server with `npm start`.

---

## 10. Testing & Benchmarking

`mongocache` comes with an automated, comprehensive test suite using Node's native test runner and an in-memory MongoDB server.

### Run All Tests
```bash
npm test
```

### Run Specific Test Suites
```bash
npm run test:unit          # Unit tests: canonicalization, LRU store, TTL, inflight
npm run test:parity        # Driver parity tests: findOne, find, aggregate, distinct
npm run test:invalidation  # Write-eviction, race detection, TTL expiry
npm run test:concurrency   # 100 concurrent misses stampede test
npm run test:security      # User scope isolation & option validation
```

### Run Benchmarks
Measure hit vs miss latency and concurrency throughput:
```bash
npm run bench
```

Example benchmark results:
```
--- findOne latency (small document) ---
  raw driver  (network + query)      mean=0.221ms  p50=0.196ms  p95=0.335ms
  mongocache  (cache miss)           mean=0.221ms  p50=0.204ms  p95=0.291ms
  mongocache  (cache HIT)            mean=0.008ms  p50=0.009ms  p95=0.010ms  (27x faster!)

--- concurrent reads (50 at once) ---
  raw driver  concurrent findOne     mean=0.140ms  p50=0.126ms  p95=0.246ms
  mongocache  concurrent findOne HIT mean=0.010ms  p50=0.009ms  p95=0.041ms
```
