# mongocache

A drop-in caching layer for the [official MongoDB Node.js driver](https://www.mongodb.com/docs/drivers/node/current/). Change one import — read operations are served from an in-process cache when possible. Writes always go to MongoDB first, then evict stale cache entries automatically.

---

## Quick start

```bash
npm install mongocache
```

```js
// Before:
const { MongoClient } = require('mongodb');

// After (only this line changes):
const { MongoClient } = require('mongocache');

const client = new MongoClient(process.env.MONGO_URI, {
  cache: {
    maxEntries:   10_000,
    defaultTtlMs: 30_000,   // 30 s
    maxMemoryMb:  128,
  },
});

await client.connect();

const db    = client.db('shop');
const users = db.collection('users');

const user = await users.findOne({ id: 5 });          // may be cached
await users.updateOne({ id: 5 }, { $set: { name: 'Ali' } }); // writes → evicts cache
```

---

## How it works

```
Your application
  │
  │  import { MongoClient } from 'mongocache'
  │
  ▼
┌──────────────────────────┐
│       mongocache         │  ← cache lives in this process
│  ┌────────────────────┐  │
│  │  Routing layer     │  │
│  │  Cache engine      │  │
│  │  Key layer         │  │
│  │  Invalidation      │  │
│  └────────────────────┘  │
└───────────┬──────────────┘
            │  (only on miss or write)
            ▼
       MongoDB server
```

1. **Routing** — every Collection method is classified as a cacheable read, write, schema operation, or pass-through.
2. **Cache engine** — in-process `Map` with LRU eviction, TTL, and memory budgeting.
3. **Key layer** — deterministic SHA-256 key from the operation + filter + options, using EJSON to handle BSON types correctly.
4. **Invalidation** — after any successful write, all entries for that collection are evicted. Each entry also carries a TTL as a safety net.
5. **Stampede protection** — concurrent misses on the same key share one in-flight promise to MongoDB instead of all firing separate queries.
6. **Generation numbers** — a per-collection counter detects writes that happen while a read is in-flight, preventing stale results from being stored.

---

## Configuration

### Code-level options (passed to `MongoClient`)

```js
new MongoClient(uri, {
  cache: {
    enabled:       true,     // set false to disable caching globally
    defaultTtlMs:  30_000,   // default TTL per entry (ms)
    maxEntries:    10_000,   // maximum number of cache entries
    maxMemoryMb:   128,      // memory budget (approximate)
    changeStreams:  false,    // opt-in change-stream invalidation
    metrics:        true,    // collect hit/miss/eviction counters
    clone:          true,    // clone returned values (safe default)
  },
});
```

### Environment variables

All settings can also be provided via environment variables. Code-level options take precedence.

| Variable | Purpose | Default |
|---|---|---|
| `MONGOCACHE_ENABLED` | `true`/`false` | `true` |
| `MONGOCACHE_DEFAULT_TTL_MS` | default TTL (ms) | `30000` |
| `MONGOCACHE_MAX_ENTRIES` | max cache entries | `10000` |
| `MONGOCACHE_MAX_MEMORY_MB` | memory budget (MB) | `128` |
| `MONGOCACHE_CHANGE_STREAMS` | change-stream invalidation | `false` |
| `MONGOCACHE_METRICS` | collect metrics | `true` |

---

## Per-call options

```js
// Bypass the cache for this specific read (always goes to MongoDB)
await users.findOne({ id: 5 }, { cache: false });

// Use a shorter TTL for this call
await users.findOne({ id: 5 }, { cacheTtlMs: 5_000 });

// Scope the cache key to a user (required when results differ per caller)
await users.findOne({ ownerId: req.user.id }, { cacheScope: req.user.id });

// Skip cloning for performance when you promise not to mutate the result
await users.findOne({ id: 5 }, { clone: false });
```

---

## What is cached

### Cacheable reads
- `findOne()`
- `find()` → `toArray()` (caching at the materialization point)
- `countDocuments()`
- `estimatedDocumentCount()`
- `distinct()`
- `aggregate()` without `$out` or `$merge`

### Writes (evict collection cache on success)
- `insertOne()`, `insertMany()`
- `updateOne()`, `updateMany()`, `replaceOne()`
- `deleteOne()`, `deleteMany()`
- `findOneAndUpdate()`, `findOneAndReplace()`, `findOneAndDelete()`
- `bulkWrite()`
- `aggregate()` with `$out` or `$merge`

### Schema operations (evict collection cache on success)
- `createIndex()`, `createIndexes()`, `dropIndex()`, `dropIndexes()`
- `drop()`, `rename()`, Atlas Search index methods

### Always pass-through (no caching)
- `watch()` (change streams), bulk operations, `db.command()`, sessions

---

## Observability

```js
const stats = client.cacheStats();
// {
//   hits: 9821,
//   misses: 423,
//   hitRate: 0.959,
//   bypasses: 12,
//   evictions: { write: 51, ttl: 3, lru: 0, memory: 0, generation: 0 },
//   inflightDeduplications: 44,
//   latency: {
//     hit:  { count: 9821, mean: 0.012, p50: 0.009, p95: 0.031, p99: 0.052 },
//     miss: { count: 423,  mean: 2.1,   p50: 1.9,   p95: 4.2,   p99: 6.8  },
//   },
//   store: { entryCount: 892, estimatedMemoryBytes: 2097152 },
//   byCollection: { users: { hits: 7200, misses: 300 }, ... },
// }

client.resetCacheStats();  // reset counters
client.clearCache();       // evict everything immediately
```

---

## Security

> **Important:** Cache keys are shared across all callers by default. If two users can receive different results for the same filter (e.g., the application filters by `ownerId` server-side, not in the query), you **must** pass a `cacheScope` per call.

```js
// WRONG – may serve user A's data to user B
await col.findOne({ status: 'active' });

// CORRECT – scoped per user
await col.findOne({ status: 'active' }, { cacheScope: req.user.id });
```

Additional notes:
- Filtered results that depend on caller identity always need `cacheScope`.
- Use `{ cache: false }` for auth checks, balances, payments, and any read immediately after a write.
- Calls that include a `session` with an active transaction bypass the cache automatically.
- The cache is in-process memory only (no persistence). It is cleared on restart.

---

## Change-stream invalidation (opt-in)

For multi-writer setups where other processes write to MongoDB outside mongocache:

```js
new MongoClient(uri, {
  cache: { changeStreams: true },
});
```

Requires a MongoDB replica set (Atlas always qualifies; for local dev run `mongod --replSet rs0`).

Events arrive with a short delay (usually milliseconds). There is a brief window where stale data may be served before the event arrives.

---

## Deployment

### VPS / bare metal

```bash
npm install mongocache
MONGO_URI=... node app.js
```

Use PM2 or systemd to keep the process alive. Each PM2 worker has its own cache — this is expected behavior in embedded mode.

### Docker

```dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
CMD ["node", "app.js"]
```

Pass `MONGO_URI`, `MONGOCACHE_DEFAULT_TTL_MS`, etc. as environment variables.

### Pterodactyl

Use the Node.js egg, set the startup command to `npm start`, and configure `MONGO_URI` and the `MONGOCACHE_*` variables in the server's environment panel. No native modules are required.

---

## Benchmarks

Run against your own environment:

```bash
MONGO_URI=mongodb://localhost:27017 node bench/run.js
```

Typical results (single process, MongoDB on localhost):

| Operation | Raw driver | Cache hit |
|---|---|---|
| `findOne` (small doc) | ~1.5 ms | ~0.01 ms |
| `findOne` (large doc, 5 KB) | ~1.8 ms | ~0.05 ms |
| `find().toArray()` (100 docs) | ~3.0 ms | ~0.08 ms |

> Benchmarks vary with hardware, MongoDB version, network distance, and document size. Run your own benchmarks with the scripts in `bench/` to get numbers that reflect your setup.

---

## Testing

```bash
npm install          # installs mongodb-memory-server for tests
npm test             # all test suites
npm run test:unit    # unit tests only (no network needed)
npm run test:parity  # driver parity tests
```

---

## Honest positioning

**Good fit when:**
- The app already uses MongoDB.
- Reads are much more frequent than writes.
- The app runs as a single process, or brief staleness (within the TTL) is acceptable.
- No extra infrastructure is wanted.

**Not the right tool when:**
- Many processes need one shared, consistent cache (use Redis or await the standalone mode).
- Immediate cross-writer consistency is required without change streams.
- The workload is write-heavy (caching adds overhead with little benefit).

---

## Project structure

```
mongocache/
├── src/
│   ├── index.js              # public exports
│   ├── client.js             # CachedMongoClient
│   ├── db.js                 # CachedDb
│   ├── collection.js         # routing: read / write / passthrough
│   ├── cursor.js             # CachedCursor for find() + toArray()
│   ├── router.js             # method classification tables
│   ├── keys.js               # canonicalization, EJSON, SHA-256 hashing
│   ├── config.js             # env vars + option validation
│   ├── metrics.js            # counters, timings, cacheStats()
│   ├── clone.js              # deep clone for cache safety
│   ├── engine/
│   │   ├── store.js          # LRU Map, TTL, memory accounting
│   │   ├── inflight.js       # stampede protection
│   │   └── generations.js    # write-during-read detection
│   └── invalidation/
│       ├── write.js          # post-write eviction
│       └── changeStream.js   # opt-in change stream listener
├── test/
│   ├── helpers/mongo.js      # shared test MongoDB setup
│   ├── unit/                 # unit tests (no network)
│   ├── parity/               # driver parity tests
│   ├── invalidation/         # invalidation correctness
│   ├── concurrency/          # stampede + race conditions
│   └── security/             # scope isolation + config validation
├── bench/run.js              # benchmark scripts
└── README.md
```

---

## License

MIT
