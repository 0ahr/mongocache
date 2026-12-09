# mongocache Live Benchmark Results (Azure Cosmos DB for MongoDB)

- **Target Cluster:** Azure Cosmos DB for MongoDB (TLS + `SCRAM-SHA-256`, `retrywrites=false`)
- **Runtime:** Node.js `v22.16.0` on `linux x64`
- **Cache Engine:** `mongocache` C++20 N-API engine (`WyHash-128` + `MCBIN` + `LZ4 v1.10.0` + `Zstd v1.5.7` + NVMe disk slab + Two-Tier `_id` Point Invalidation)
- **Driver:** Official `mongodb` v6.22.0 (`maxPoolSize: 250`, `minPoolSize: 20`)
- **Recorded Errors:** 0 errors across all runs
- **Timestamps (UTC):** Full suite `2026-12-02T07:46:06.272Z` | v2 Mixed suite (`bench/mixed-bench.js`) `2026-12-02T08:29:47Z`

---

## 1. 100 Transactions (Sequential — Single-Client WAN Latency)

| Operation | Raw Total | Raw Ops/s | Raw p50 | Raw p99 | Cache Total (`clone: true`) | Cache Ops/s | Cache p50 | Cache p99 | Cache Total (`clone: false`) | No-Clone Ops/s | Speedup (`clone` / `no-clone`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `findOne` (small doc, 1-arg) | 6.01s | 16.6/s | 55.97ms | 395.73ms | 5.54ms | 18,061/s | 0.0380ms | 0.4632ms | 2.11ms | 47,330/s | **1,086x** / **2,846x** |
| `findOne` (~5KB doc) | 6.06s | 16.5/s | 59.90ms | 70.11ms | 17.26ms | 5,793/s | 0.1337ms | 0.5125ms | 2.57ms | 38,911/s | **351x** / **2,358x** |
| `findOne` (~20KB doc) | 8.08s | 12.4/s | 78.51ms | 272.94ms | 52.21ms | 1,915/s | 0.4660ms | 1.32ms | 1.47ms | 68,094/s | **155x** / **5,502x** |
| `find().sort().limit(20).toArray()` | 5.64s | 17.7/s | 56.26ms | 64.07ms | 25.71ms | 3,890/s | 0.2382ms | 0.7462ms | 8.41ms | 11,896/s | **220x** / **671x** |
| `find().map().toArray()` | 5.64s | 17.7/s | 56.09ms | 68.70ms | 24.18ms | 4,135/s | 0.2309ms | 0.7605ms | — | — | **233x** |
| `countDocuments` | 5.78s | 17.3/s | 57.90ms | 66.03ms | 2.40ms | 41,679/s | 0.0208ms | 0.0536ms | — | — | **2,410x** |
| `estimatedDocumentCount` | 11.91s | 8.4/s | 112.41ms | 262.23ms | 1.18ms | 85,105/s | 0.0080ms | 0.1930ms | — | — | **10,138x** |
| `distinct` | 5.68s | 17.6/s | 56.78ms | 61.77ms | 2.89ms | 34,609/s | 0.0271ms | 0.0550ms | — | — | **1,967x** |
| `aggregate` (`$match`+`$group`+`$sort`) | 5.80s | 17.3/s | 57.97ms | 73.55ms | 12.78ms | 7,823/s | 0.1107ms | 0.5487ms | — | — | **453x** |
| `aggregate` (`$lookup` join) | 5.78s | 17.3/s | 58.00ms | 63.49ms | 7.78ms | 12,859/s | 0.0657ms | 0.4685ms | — | — | **743x** |

---

## 2. 100 Transactions (Concurrent = 25 & 100-Way Cold Stampede)

| Operation | Raw Total | Raw Ops/s | Raw p50 | Raw p99 | Cache Total (`clone: true`) | Cache Ops/s | Cache p50 | Cache p99 | Cache Total (`clone: false`) | No-Clone Ops/s | Speedup (`clone` / `no-clone`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `findOne` (20 hot keys) | 612.22ms | 163.3/s | 69.56ms | 609.71ms | 79.11ms | 1,264/s | 0.4496ms | 78.15ms | 1.92ms | 52,130/s | **7.7x** / **319x** |
| `find().limit(20).toArray()` | 529.01ms | 189.0/s | 61.92ms | 526.63ms | 18.35ms | 5,451/s | 4.39ms | 5.49ms | 5.94ms | 16,844/s | **28.8x** / **89.1x** |
| Cold Stampede (`100` concurrent misses on 1 key) | 708.78ms | 141.1/s | 228.64ms | 701.40ms | 137.04ms | 729.7/s | 135.25ms | 136.97ms | — | — | **5.2x** |

---

## 3. 10,000 Transactions (Concurrent = 150)

> Mixed rows updated from live `bench/mixed-bench.js` run with v2 **Two-Tier `_id` Point Invalidation + Write-Through** (`0` generation rejections on 98/2 & 95/5 write-through vs. `9,755` / `0.3x` before).

| Operation | Raw Total | Raw Ops/s | Raw p50 | Raw p99 | Cache Total (`clone: true`) | Cache Ops/s | Cache p50 | Cache p99 | Cache Total (`clone: false`) | No-Clone Ops/s | Speedup (`clone` / `no-clone`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `findOne` (50 small docs, 1-arg) | 12.06s | 829.5/s | 148.83ms | 421.58ms | 786.92ms | 12,708/s | 0.8428ms | 335.93ms | 147.94ms | 67,593/s | **15.3x** / **81.5x** |
| `findOne` (~5KB doc) | 38.72s | 258.3/s | 444.46ms | 1.92s | 1.22s | 8,206/s | 17.41ms | 24.41ms | 109.25ms | 91,531/s | **31.8x** / **354x** |
| `find().sort().limit(20).toArray()` | 11.37s | 879.6/s | 120.50ms | 628.34ms | 1.11s | 9,046/s | 15.92ms | 28.48ms | 284.70ms | 35,125/s | **10.3x** / **39.9x** |
| `countDocuments` | 4.49s | 2,229/s | 63.65ms | 101.51ms | 88.88ms | 112,509/s | 1.07ms | 5.44ms | — | — | **50.5x** |
| `distinct` | 5.07s | 1,972/s | 72.66ms | 135.79ms | 145.77ms | 68,601/s | 1.84ms | 3.99ms | — | — | **34.8x** |
| `aggregate` (`$match`+`$group`+`$sort`) | 6.56s | 1,525/s | 86.06ms | 205.06ms | 578.88ms | 17,275/s | 7.80ms | 20.24ms | — | — | **11.3x** |
| Mixed 98% `findOne` / 2% `updateOne` *(v2 two-tier `_id`)* | 18.38s | 544.1/s | 213.13ms | 995.16ms | 1.40s | 7,136/s | 1.154ms | 491.37ms | — | — | **13.1x** |
| Mixed 98% `findOne` / 2% `updateOne` (rotating `_id`s) | 8.73s | 1,145/s | 119.55ms | 194.18ms | 1.41s | 7,078/s | 1.702ms | 419.48ms | — | — | **6.2x** |
| Mixed 95% `findOne` / 5% `findOneAndUpdate(after)` (rotating `_id`s) | 6.93s | 1,444/s | 92.70ms | 139.39ms | 1.91s | 5,236/s | 24.1µs | 393.06ms | — | — | **3.6x** |

### Mixed Workload Cache Diagnostics (from `bench/mixed-bench.js`)

| Mixed Run (10,000 tx, Concurrent = 150) | Hits | Misses | Hit Rate | Write Evictions | Generation Rejections | Speedup |
|---|---:|---:|---:|---:|---:|---:|
| Mixed 98/2 (previous collection-wide v1 baseline) | — | — | — | 64 (full col) | 9,755 | **0.3x** |
| Mixed 98/2 (`updateOne`, v2 two-tier `_id`) | 9,800 | 49 | 99.5% | 0 | 0 | **13.1x** |
| Mixed 98/2 (`updateOne`, rotating all 50 `_id`s) | 9,109 | 202 | 97.8% | 94 (single-`_id`) | 100 | **6.2x** |
| Mixed 95/5 (`findOneAndUpdate(after)` write-through, rotating all 50 `_id`s) | 9,451 | 49 | 99.5% | 502 (single-`_id`) | 0 | **3.6x** |

---

## 4. 50,000 Transactions (Concurrent = 200 — Max Scale)

### Head-to-Head (Raw Driver vs. `mongocache`)

| Operation | Raw Total | Raw Ops/s | Raw p50 | Raw p99 | Cache Total (`clone: true`) | Cache Ops/s | Cache p50 | Cache p99 | Cache Total (`clone: false`) | No-Clone Ops/s | Speedup (`clone` / `no-clone`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `findOne` (50 small docs, `metrics: true`) | 25.99s | 1,924/s | 90.72ms | 289.22ms | 990.74ms | 50,467/s | 3.20ms | 33.12ms | 607.58ms | 82,294/s | **26.2x** / **42.8x** |
| `findOne` (50 small docs, `metrics: false` fast path) | 25.99s | 1,924/s | 90.72ms | 289.22ms | 1.43s | 35,003/s | 3.24ms | 52.53ms | 541.04ms | 92,414/s | **18.2x** / **48.0x** |

### Additional 50,000-Transaction Workloads (`mongocache`)

| Operation | Transactions | Cache Total (`clone: true`) | Cache Ops/s | Cache p50 | Cache p99 | Cache Total (`clone: false`) | No-Clone Ops/s |
|---|---:|---:|---:|---:|---:|---:|---:|
| `findOne` (~5KB doc) | 50,000 | 6.10s | 8,200/s | 23.86ms | 31.56ms | 557.33ms | 89,714/s |
| `findOne` (~20KB doc) | 50,000 | 17.98s | 2,780/s | 71.10ms | 99.64ms | 559.75ms | 89,326/s |
| `find().sort().limit(20).toArray()` | 50,000 | 5.54s | 9,032/s | 21.03ms | 33.14ms | 1.40s | 35,822/s |
| `countDocuments` | 50,000 | 370.40ms | 134,988/s | 1.35ms | 3.25ms | — | — |
| `estimatedDocumentCount` | 50,000 | 291.77ms | 171,370/s | 1.03ms | 2.32ms | — | — |
| `distinct` | 50,000 | 654.97ms | 76,340/s | 2.38ms | 4.60ms | — | — |
| `aggregate` (`$match`+`$group`+`$sort`) | 50,000 | 2.64s | 18,971/s | 9.90ms | 18.87ms | — | — |
| `aggregate` (`$lookup` join) | 50,000 | 2.42s | 20,688/s | 8.88ms | 17.29ms | — | — |

---

## 5. Compression & Storage Mode Matrix (10,000 tx on 5KB + 20KB Docs, `clone: true`)

| Mode (`storage` + `compression`) | Total Time | Ops/s | p50 | p99 | RAM Used | Disk Used | Entries (RAM / Disk) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `memory` + `none` | 2.27s | 4,415/s | 22.13ms | 27.12ms | 29.9 KB | 0 B | 2 / 0 |
| `memory` + `lz4` | 2.34s | 4,270/s | 22.84ms | 28.38ms | 2.2 KB | 0 B | 2 / 0 |
| `memory` + `zstd` | 2.41s | 4,153/s | 23.36ms | 30.99ms | 1.3 KB | 0 B | 2 / 0 |
| `disk` (`maxMemoryMb: 0`) + `none` | 2.37s | 4,220/s | 23.04ms | 32.27ms | 0 B | 29.5 KB | 0 / 2 |
| `disk` (`maxMemoryMb: 0`) + `lz4` | 2.49s | 4,019/s | 23.66ms | 38.16ms | 0 B | 1.7 KB | 0 / 2 |
| `disk` (`maxMemoryMb: 0`) + `zstd` | 2.54s | 3,937/s | 24.30ms | 39.54ms | 0 B | 913 B | 0 / 2 |
| `hybrid` (`1MB RAM` + Disk) + `lz4` | 2.36s | 4,234/s | 22.53ms | 35.92ms | 2.2 KB | 0 B | 2 / 0 |
| `hybrid` (`1MB RAM` + Disk) + `zstd` | 2.47s | 4,041/s | 24.13ms | 30.70ms | 1.3 KB | 0 B | 2 / 0 |

---

## 6. Cache Engine Snapshot at End of Full-Suite Baseline Run

```json
{
  "hits": 740711,
  "misses": 9906,
  "bypasses": 0,
  "errors": 0,
  "hitRate": 0.987,
  "evictions": {
    "write": 64,
    "ttl": 0,
    "lru": 0,
    "memory": 0,
    "disk": 0,
    "generation": 9755
  },
  "inflightDeduplications": 1510,
  "latency": {
    "hit": {
      "count": 1000,
      "mean": 0.035,
      "p50": 0.033,
      "p95": 0.049,
      "p99": 0.061
    },
    "miss": {
      "count": 1000,
      "mean": 124.688,
      "p50": 123.738,
      "p95": 141.222,
      "p99": 147.421
    }
  },
  "byCollection": {
    "bench_1796197282818": {
      "hits": 740711,
      "misses": 9906
    }
  },
  "store": {
    "entryCount": 58,
    "ramEntryCount": 58,
    "diskEntryCount": 0,
    "estimatedMemoryBytes": 50443,
    "diskBytes": 0,
    "diskFileBytes": 0
  }
}
```
