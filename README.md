<div align="center">

<img src="https://capsule-render.vercel.app/api?type=waving&color=gradient&customColorList=2,3,10&height=200&text=mongocache&fontSize=56&fontAlignY=38&desc=a%20native%20cache%20that%20lives%20inside%20the%20MongoDB%20Node.js%20driver&descAlignY=60&fontColor=ffffff" width="100%" alt="mongocache" />

<br />

**Change one `require()` line. Turn 60 ms round-trips into microseconds.**

<br />

![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![Engine](https://img.shields.io/badge/engine-C%2B%2B20%20N--API-00599C?style=flat-square&logo=cplusplus&logoColor=white)
![Compression](https://img.shields.io/badge/compression-LZ4%20%2B%20Zstd-7B61FF?style=flat-square)
![Tests](https://img.shields.io/badge/tests-134%20passing-2EA44F?style=flat-square&logo=checkmarx&logoColor=white)
![License](https://img.shields.io/github/license/new-gui/mongocache?style=flat-square)
![Stars](https://img.shields.io/github/stars/new-gui/mongocache?style=flat-square&logo=github)

[**Quick start**](#-quick-start) ˖ [**Why**](#-why-this-exists) ˖ [**Benchmarks**](#-benchmarks) ˖ [**How it works**](#-how-it-works) ˖ [**Config**](#-configuration) ˖ [**Metrics**](#-metrics)

</div>

<br />

## ✦ The pitch

Your MongoDB is across the internet. Every `findOne` pays 20–150 ms just to get there and back, even when the answer hasn't changed in an hour.

**mongocache** wraps the official `mongodb` v7 driver with a cache engine written in C++20. You swap one import. Reads that hit the cache come back in microseconds, and writes through the same client invalidate exactly what they should. No Redis, no wrapper functions, no key naming scheme to maintain.

```diff
- const { MongoClient } = require('mongodb');
+ const { MongoClient } = require('mongocache-js');
```

Everything else stays the same: `MongoClient`, `Db`, `Collection`, cursors, `ObjectId` and the rest of the BSON types. Subclasses even pass `instanceof` checks against `mongodb`.

<br />

## ✧ What you get

|  |  |
|---|---|
| 🪄 **Drop-in** | Same API as the official driver. Nothing to rewrite. |
| 🧠 **Off-heap engine** | Entries are stored in a compact binary format (MCBIN) outside the V8 heap, so a big cache doesn't mean big GC pauses. `Date`, `ObjectId`, `Decimal128`, `Long`, `UUID`, `Buffer`, `Map`, `Set` and `RegExp` all survive the round trip. |
| 🎯 **Precise invalidation** | Writing `_id: X` evicts `X` and any range or aggregate queries it could affect. Every other cached `_id` stays warm. |
| 🗜️ **Compression + disk** | Optional LZ4 or Zstd shrinks cached payloads by 90%+. Switch `storage` to `'disk'` or `'hybrid'` to spill cold entries to an append-only slab on NVMe. |
| 🛡️ **Stampede-proof** | 100 concurrent misses on the same key become one database query. Generation counters stop a slow read from caching stale data after a concurrent write. |
| 🔄 **Multi-writer ready** | Opt in to `changeStreams: true` to invalidate on writes from other processes. Reads inside a transaction session bypass the cache. |

<br />

## ➤ Quick start

You'll need a C/C++20 toolchain (`g++` or `clang++`, plus Node headers). That's standard on Linux and macOS, and `npm install` compiles the addon for you.

```bash
npm install mongocache-js mongodb
```

```js
const { MongoClient } = require('mongocache-js');

const client = new MongoClient(process.env.MONGO_URI, {
  cache: {
    defaultTtlMs: 30_000, // safety TTL
    maxMemoryMb: 128,     // hard off-heap budget
  },
});

await client.connect();
const users = client.db('shop').collection('users');

// 1. Miss: goes to MongoDB (~60 ms over WAN), result is cached
const alice = await users.findOne({ _id: 'user_1' });

// 2. Hit: served in microseconds
await users.findOne({ _id: 'user_1' });

// 3. Write: updates the DB, evicts only user_1 (user_2, user_3... stay cached)
await users.updateOne({ _id: 'user_1' }, { $set: { plan: 'pro' } });

// 4. Write-through: updates the DB and seeds the cache with the new document
await users.findOneAndUpdate(
  { _id: 'user_2' },
  { $inc: { logins: 1 } },
  { returnDocument: 'after' }
);

console.log(client.cacheStats());
await client.close();
```

`await MongoClient.connect(uri, options)` works too. A runnable version lives in [`examples/quickstart.js`](./examples/quickstart.js).

<br />

## ✦ Why this exists

Most people fix slow Mongo reads one of four ways. Here's the honest comparison.

| | **mongocache** | Redis cache-aside | Mongoose plugins | `lru-cache` wrapper |
|---|---|---|---|---|
| Works with the raw `mongodb` driver | ✅ drop-in | ⚠️ wrap every query | ❌ Mongoose only | ⚠️ wrap every query |
| Extra infrastructure | none | Redis server | often Redis too | none |
| Hit latency | ~8–38 µs | ~0.3–2 ms (network) | µs (L1) / ms (L2) | ~1–50 µs |
| Invalidation | automatic, per `_id` | manual | Mongoose hooks only | TTL or manual |
| Stampede protection | built in | write your own lock | partial | write your own |
| Keeps BSON types | ✅ native | ❌ lost in `JSON.stringify` | via schemas | depends |
| Shared across processes | opt-in change streams | ✅ out of the box | via Redis pub/sub | ❌ per process |

### Pick mongocache if

- You use the **official driver directly**, not Mongoose.
- Your database is far away (Atlas, Cosmos DB, DocumentDB) and round-trips are the bottleneck.
- You'd rather not run, pay for, or secure another service.
- You cache big documents or run in tight RAM, where compression and disk spill help.
- You run one service or a replica set, and per-`_id` invalidation plus optional change streams fits your consistency needs.

### Skip it if

- You have lots of stateless serverless functions that need **one shared cache** and no replica set for change streams. Use Redis.
- Your app is built around **Mongoose** and already leans on `speedgoose` or `ts-cache-mongoose`.
- Nearly every operation is an uncached write, or must read its own external writes immediately. (You can still force fresh reads per call with `{ cache: false }`.)

<br />

## ⚡ Benchmarks

Measured live against **Azure Cosmos DB for MongoDB** over TLS, using `mongodb@6.22.0` on Node `v22.16.0`, with **zero errors** across all runs. Full 50,000-transaction tables are in [`BENCHMARKS.md`](./BENCHMARKS.md).

> **Read these fairly.** The raw driver is slow here because every call crosses the internet. The speedups mostly show what removing a network hop is worth. Your numbers depend on your latency to the database and your hit rate.

| Workload | Scale | Raw driver | mongocache `clone: true` | mongocache `clone: false` | Speedup |
|---|---|---:|---:|---:|---:|
| `findOne`, small doc | 100 sequential | 6.01 s | 5.54 ms | 2.11 ms | **1,086×** / **2,846×** |
| `estimatedDocumentCount` | 100 sequential | 11.91 s | 1.18 ms | n/a | **10,138×** |
| `findOne`, 50 docs, metrics on | 50k, concurrency 200 | 25.99 s | 990.74 ms | 607.58 ms | **26.2×** / **42.8×** |
| `findOne`, metrics off | 50k, concurrency 200 | 25.99 s | 1.43 s | 541.04 ms | **18.2×** / **48.0×** |
| `countDocuments` | 50k, concurrency 200 | n/a | 370.40 ms | n/a | n/a |
| Mixed 98% read / 2% `updateOne` | 10k, concurrency 150 | 18.38 s | 1.40 s | n/a | **13.1×** |
| Mixed 98/2, rotating all 50 `_id`s | 10k, concurrency 150 | 8.73 s | 1.41 s | n/a | **6.2×** (97.8% hit rate) |
| Mixed 95/5 `findOneAndUpdate` (after) | 10k, concurrency 150 | 6.93 s | 1.91 s (24.1 µs p50) | n/a | **3.6×** (99.5% hit rate) |

### Compression and disk spill

10,000 transactions on 5 KB + 20 KB documents, `clone: true`:

| Mode | Time | Ops/s | RAM used | Disk used |
|---|---:|---:|---:|---:|
| `memory` + none | 2.27 s | 4,415 | 29.9 KB | 0 B |
| `memory` + `lz4` | 2.34 s | 4,270 | 2.2 KB (**−92.6%**) | 0 B |
| `memory` + `zstd` | 2.41 s | 4,153 | 1.3 KB (**−95.6%**) | 0 B |
| `disk` + `zstd` | 2.54 s | 3,937 | 0 B | 913 B |

<br />

## ◈ How it works

```mermaid
flowchart LR
    A["App call<br/>find / aggregate / write"] --> B{"Cacheable?<br/>(cache:false or session)"}
    B -- "no" --> DB[("MongoDB")]
    B -- "yes" --> C["WyHash-128 key<br/>+ generation"]
    C --> D{"C++20 store<br/>RAM LRU / NVMe slab"}
    D -- "hit" --> R["Decoded result<br/>(microseconds)"]
    D -- "miss" --> E["In-flight dedupe<br/>1 DB call per key"]
    E --> DB
    DB -- "response, generation still valid" --> D
    B -- "write" --> DB
    DB -- "confirmed write" --> W{"single scalar _id?"}
    W -- "yes" --> P["Evict that _id<br/>+ dependent queries<br/>(write-through if 'after')"]
    W -- "no (bulk)" --> Q["Evict collection<br/>+ $lookup dependents"]
    P --> D
    Q --> D
```

**Two-tier invalidation.** Tier 1 caches `findOne({ _id })` by collection and `_id` hash, with an 8,192-stripe generation array. A write to `_id: X` evicts only `X` and bumps its stripe. Tier 2 covers `find()`, `countDocuments()`, `distinct()`, `aggregate()` and `$lookup` dependents, which are invalidated by any write to the collection.

**Deterministic hashing.** Object keys are sorted (safely handling `__proto__` and null-prototype objects), BSON type tags are preserved (so `1` and `'1'` never collide), and `Map`, `Set` and `RegExp` are canonicalized. Options like `explain`, `raw`, `readConcern`, `projection` and `cacheScope` produce separate cache entries.

**Fast paths.** A one-argument `findOne({ _id })` skips option cloning and hands hashing and generation lookup straight to C++. Setting `metrics: false` also drops the per-request `performance.now()` calls.

<br />

## ⚙ Configuration

Precedence is code options, then environment variables, then defaults.

```js
const client = new MongoClient(process.env.MONGO_URI, {
  maxPoolSize: 200, // normal driver options pass straight through

  cache: {
    enabled: true,          // global on/off
    defaultTtlMs: 30_000,   // entry TTL
    maxMemoryMb: 128,       // off-heap RAM budget (0 allowed only with storage: 'disk')
    compression: 'none',    // 'none' | 'lz4' | 'zstd'
    compressMinBytes: 512,  // only compress entries at least this big
    compressionLevel: 1,    // LZ4 acceleration or Zstd level
    storage: 'memory',      // 'memory' | 'disk' | 'hybrid'
    diskPath: null,         // NVMe directory (default: temp dir)
    maxDiskMb: 1024,        // disk slab budget
    changeStreams: false,   // oplog-based invalidation (replica sets)
    metrics: true,          // hit/miss/latency stats
    clone: true,            // deep-clone cached objects on hit
    cacheScope: null,       // default tenant/user scope
  },
});
```

<details>
<summary><b>Environment variables</b></summary>

<br />

| Variable | Values | Default |
|---|---|---|
| `MONGOCACHE_ENABLED` | `true` / `false` | `true` |
| `MONGOCACHE_DEFAULT_TTL_MS` | positive int | `30000` |
| `MONGOCACHE_MAX_MEMORY_MB` | int (`>=0` for disk, `>0` otherwise) | `128` |
| `MONGOCACHE_COMPRESSION` | `none` / `lz4` / `zstd` | `none` |
| `MONGOCACHE_COMPRESS_MIN_BYTES` | non-negative int | `512` |
| `MONGOCACHE_COMPRESSION_LEVEL` | integer | `1` |
| `MONGOCACHE_STORAGE` | `memory` / `disk` / `hybrid` | `memory` |
| `MONGOCACHE_DISK_PATH` | string | `null` (slab files are cleaned up on `close()`) |
| `MONGOCACHE_MAX_DISK_MB` | positive int | `1024` |
| `MONGOCACHE_CHANGE_STREAMS` | `true` / `false` | `false` |
| `MONGOCACHE_METRICS` | `true` / `false` | `true` |

</details>

### Storage recipes

```js
// Tight on RAM: 90%+ smaller payloads in memory
new MongoClient(uri, {
  cache: { maxMemoryMb: 64, compression: 'zstd', compressMinBytes: 256, compressionLevel: 3 },
});

// Zero-RAM cache on NVMe
new MongoClient(uri, {
  cache: { storage: 'disk', maxMemoryMb: 0, diskPath: '/mnt/nvme/mongocache', maxDiskMb: 4096, compression: 'lz4' },
});

// Hybrid: hot keys in RAM, coldest spill to disk and get promoted back on hit
new MongoClient(uri, {
  cache: { storage: 'hybrid', maxMemoryMb: 128, maxDiskMb: 2048, compression: 'zstd' },
});
```

### Per-call options

These are stripped before the query reaches MongoDB. Fields named `cache` or `clone` inside your documents are never touched.

```js
// Ground-truth read for balances, auth, payments
await accounts.findOne({ _id: id }, { cache: false });

// Short TTL for volatile data
await posts.find({ tag: 'news' }, { cacheTtlMs: 5_000 }).toArray();

// Isolate results that depend on who is asking
await feeds.findOne({ active: true }, { cacheScope: req.user.id });

// Zero-copy hit: treat the result as immutable
await config.findOne({ _id: 'global' }, { clone: false });
```

> ⚠️ **Security.** Cache entries are shared across the whole process unless you set `cacheScope`. If a query's result depends on the caller in a way the filter doesn't show, pass `{ cacheScope: userId }`. Reads inside a `session` bypass the cache automatically.

### What's supported

| Category | Methods | Behavior |
|---|---|---|
| **Point & single reads** | `findOne`, `countDocuments`, `estimatedDocumentCount`, `distinct` | Cached. One-arg `findOne({ _id })` uses the Tier-1 fast path. |
| **Cursors** | `find().sort().skip().limit().project().hint().map().toArray()` | Cached on `.toArray()`, isolated by modifiers. Streaming (`next`, `hasNext`, `forEach`, `for await`) passes through. |
| **Aggregations** | read pipelines, `$out`, `$merge` | Read pipelines cache on `.toArray()` and track `$lookup` collections. `$out`/`$merge` run on the DB, then evict source and target. |
| **Point writes** | `insertOne`, `updateOne`, `replaceOne`, `deleteOne`, `findOneAndUpdate/Replace/Delete` | Evict only that `_id` plus Tier-2 queries. `returnDocument: 'after'` writes through. |
| **Bulk writes** | `insertMany`, `updateMany`, `deleteMany`, `bulkWrite`, ordered/unordered bulk ops | Evict the whole collection after the DB confirms. |
| **Schema & admin** | `createIndex`, `dropIndex`, `drop`, `rename`, search-index changes, `dropCollection`, `dropDatabase`, `renameCollection` | Evict affected collections and `$lookup` dependents. `listIndexes` passes through. |
| **Transactions & streams** | `withTransaction`, `commitTransaction`, `watch`, `db.command` | Reads in a session bypass the cache. A commit evicts every collection written in the transaction. |

<br />

## ⌁ Multi-process and deployment

External writers, or sibling workers under PM2 or Node cluster, can change data behind your cache. Turn on change streams (needs a replica set or Atlas) and each process invalidates itself:

```js
new MongoClient(process.env.MONGO_URI, {
  cache: { changeStreams: true, defaultTtlMs: 30_000 },
});
```

Each worker keeps its own local cache, so there's no IPC cost on reads.

**Docker.** The native addon compiles during `npm ci`, so the build stage needs a toolchain:

```dockerfile
FROM node:22-alpine
RUN apk add --no-cache python3 make g++
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV MONGOCACHE_MAX_MEMORY_MB=128 MONGOCACHE_COMPRESSION=lz4
CMD ["node", "app.js"]
```

<br />

## ◉ Metrics

```js
client.cacheStats();      // hit rate, p50/p95/p99, RAM vs disk bytes, per-collection counts
client.resetCacheStats(); // zero the counters, keep the entries
client.clearCache();      // evict everything and bump the global generation
```

With `metrics: false`, `cacheStats()` returns `{ enabled: false }`.

<details>
<summary><b>Sample output</b></summary>

```json
{
  "hits": 9800,
  "misses": 49,
  "bypasses": 0,
  "errors": 0,
  "hitRate": 0.995,
  "evictions": { "write": 502, "ttl": 0, "lru": 0, "memory": 0, "disk": 0, "generation": 0 },
  "inflightDeduplications": 48,
  "latency": {
    "hit":  { "count": 1000, "mean": 0.035,   "p50": 0.033,   "p95": 0.049,   "p99": 0.061 },
    "miss": { "count": 49,   "mean": 124.688, "p50": 123.738, "p95": 141.222, "p99": 147.421 }
  },
  "byCollection": { "users": { "hits": 9800, "misses": 49 } },
  "store": {
    "entryCount": 50,
    "ramEntryCount": 50,
    "diskEntryCount": 0,
    "estimatedMemoryBytes": 50443,
    "diskBytes": 0,
    "diskFileBytes": 0
  }
}
```

</details>

<br />

## ✎ Contributing

```bash
npm run build:native                        # compile the C++20 engine + vendored LZ4/Zstd
npm test                                    # 134 tests, 37 suites (uses mongodb-memory-server)
npm run bench                               # quick local benchmark
MONGO_URI="..." node bench/mixed-bench.js   # mixed read/write benchmark over WAN
MONGO_URI="..." node bench/live-suite.js    # full 50k suite, regenerates BENCHMARKS.md
```

```text
mongocache/
├── native/
│   ├── mongocache.cc      C++20 engine: WyHash-128, MCBIN, two-tier index, LRU, disk slab
│   └── vendor/            LZ4 v1.10.0 and Zstd v1.5.7 sources
├── src/
│   ├── index.js           public exports (replaces require('mongodb'))
│   ├── driver.js          client, Db, Collection, cursors, change-stream invalidator
│   └── engine.js          addon bridge, config, store, generations, in-flight, metrics
├── scripts/build-native.js
├── bench/                 live-suite.js, mixed-bench.js, run.js
├── examples/quickstart.js
├── test/
└── BENCHMARKS.md
```

**Known gap:** there's no CI yet (no `.github/workflows`). Tests run locally. PRs that add it are very welcome.

<br />

<div align="center">

**˖ ✦ ˖**

MIT licensed. Built with C++20 for databases that are far away.

<img src="https://capsule-render.vercel.app/api?type=waving&color=gradient&customColorList=2,3,10&height=90&section=footer" width="100%" alt="" />

</div>