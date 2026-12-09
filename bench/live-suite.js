'use strict';

/**
 * bench/live-suite.js
 *
 * Comprehensive live benchmark suite (max 50,000 tx) comparing:
 *   - Raw `mongodb` driver (without mongocache)
 *   - `mongocache` C++20 native engine (`clone: true`, `clone: false`, `metrics: false`)
 *   - Compression modes (`none`, `lz4`, `zstd`) & Storage modes (`memory`, `disk`, `hybrid`)
 *
 * Writes formatted Markdown tables to BENCHMARKS.md (never writes credentials).
 */

const fs = require('fs');
const path = require('path');
const { MongoClient: DriverClient } = require('mongodb');
const { MongoClient: CachedClient } = require('../src/index');

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) {
  console.error('Error: MONGO_URI environment variable is required.');
  process.exit(1);
}

const DB_NAME = 'mongocache_live_bench';
const RUN_ID = Date.now();

function sanitizeHost(uri) {
  try {
    const u = new URL(uri.replace('mongodb+srv://', 'https://').replace('mongodb://', 'http://'));
    return u.host;
  } catch {
    return 'remote-mongodb';
  }
}

function summarize(samples, totalMs, errors) {
  const sorted = samples.slice().sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) sum += sorted[i];
  const n = sorted.length || 1;
  return {
    count: samples.length,
    totalMs,
    opsPerSec: samples.length / (totalMs / 1000),
    mean: sum / n,
    p50: sorted[Math.floor(n * 0.50)] || 0,
    p95: sorted[Math.floor(n * 0.95)] || 0,
    p99: sorted[Math.floor(n * 0.99)] || 0,
    errors,
  };
}

async function runSequential(count, fn, warmup = 2) {
  for (let i = 0; i < warmup; i++) await fn(i);
  const samples = new Float64Array(count);
  let errors = 0;
  const tStart = performance.now();
  for (let i = 0; i < count; i++) {
    const t0 = performance.now();
    try { await fn(i); } catch { errors++; }
    samples[i] = performance.now() - t0;
  }
  return summarize(samples, performance.now() - tStart, errors);
}

async function runConcurrent(count, concurrency, fn, warmup = 10, label = '') {
  for (let i = 0; i < warmup; i++) await fn(i);
  const samples = new Float64Array(count);
  let idx = 0;
  let errors = 0;
  let nextLog = 10_000;
  const tStart = performance.now();

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (true) {
        const i = idx++;
        if (i >= count) break;
        const t0 = performance.now();
        try { await fn(i); } catch { errors++; }
        samples[i] = performance.now() - t0;
        if (label && i >= nextLog) {
          nextLog += 10_000;
          const elapsed = ((performance.now() - tStart) / 1000).toFixed(1);
          console.log(`  [progress] ${label}: ${i}/${count} (${elapsed}s, errs=${errors})`);
        }
      }
    })
  );

  return summarize(samples, performance.now() - tStart, errors);
}

function fmtMs(ms) {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  if (ms >= 1) return `${ms.toFixed(2)}ms`;
  return `${ms.toFixed(4)}ms`;
}

function fmtOps(ops) {
  if (ops >= 1_000_000) return `${(ops / 1_000_000).toFixed(2)}M/s`;
  if (ops >= 1_000) return `${Math.round(ops).toLocaleString()}/s`;
  return `${ops.toFixed(1)}/s`;
}

function fmtBytes(b) {
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

function fmtSpeedup(rawTotal, cachedTotal) {
  const ratio = rawTotal / Math.max(cachedTotal, 0.0001);
  if (ratio >= 100) return `**${Math.round(ratio).toLocaleString()}x**`;
  return `**${ratio.toFixed(1)}x**`;
}

function row12(name, raw, cached, cachedNoClone = null) {
  const ncTotal = cachedNoClone ? fmtMs(cachedNoClone.totalMs) : '—';
  const ncOps = cachedNoClone ? fmtOps(cachedNoClone.opsPerSec) : '—';
  const spd = cachedNoClone
    ? `${fmtSpeedup(raw.totalMs, cached.totalMs)} / ${fmtSpeedup(raw.totalMs, cachedNoClone.totalMs)}`
    : fmtSpeedup(raw.totalMs, cached.totalMs);
  return (
    `| ${name} | ${fmtMs(raw.totalMs)} | ${fmtOps(raw.opsPerSec)} | ${fmtMs(raw.p50)} | ${fmtMs(raw.p99)} ` +
    `| ${fmtMs(cached.totalMs)} | ${fmtOps(cached.opsPerSec)} | ${fmtMs(cached.p50)} | ${fmtMs(cached.p99)} ` +
    `| ${ncTotal} | ${ncOps} | ${spd} |`
  );
}

function rowCacheOnly(name, count, cached, cachedNoClone = null) {
  const ncTotal = cachedNoClone ? fmtMs(cachedNoClone.totalMs) : '—';
  const ncOps = cachedNoClone ? fmtOps(cachedNoClone.opsPerSec) : '—';
  return (
    `| ${name} | ${count.toLocaleString()} | ${fmtMs(cached.totalMs)} | ${fmtOps(cached.opsPerSec)} ` +
    `| ${fmtMs(cached.p50)} | ${fmtMs(cached.p99)} | ${ncTotal} | ${ncOps} |`
  );
}

async function main() {
  const host = sanitizeHost(MONGO_URI);
  console.log(`\n=== Expanded Live Benchmark (max 50k tx) against ${host} ===`);
  console.log(`Node ${process.version} | ${process.platform} ${process.arch}`);

  const driverClient = new DriverClient(MONGO_URI, {
    maxPoolSize: 250,
    minPoolSize: 20,
    serverSelectionTimeoutMS: 15_000,
  });
  const cachedClient = new CachedClient(MONGO_URI, {
    maxPoolSize: 250,
    minPoolSize: 20,
    serverSelectionTimeoutMS: 15_000,
    cache: {
      defaultTtlMs: 600_000,
      maxMemoryMb: 256,
      metrics: true,
    },
  });
  const fastClient = new CachedClient(MONGO_URI, {
    maxPoolSize: 250,
    minPoolSize: 20,
    serverSelectionTimeoutMS: 15_000,
    cache: {
      defaultTtlMs: 600_000,
      maxMemoryMb: 256,
      metrics: false,
    },
  });

  await Promise.all([driverClient.connect(), cachedClient.connect(), fastClient.connect()]);

  const colName = `bench_${RUN_ID}`;
  const joinColName = `bench_join_${RUN_ID}`;
  const rawDb = driverClient.db(DB_NAME);
  const cachedDb = cachedClient.db(DB_NAME);
  const fastDb = fastClient.db(DB_NAME);

  const rawCol = rawDb.collection(colName);
  const cachedCol = cachedDb.collection(colName);
  const fastCol = fastDb.collection(colName);
  const rawJoinCol = rawDb.collection(joinColName);

  console.log('Seeding live test collections...');
  await Promise.all([
    rawCol.deleteMany({}).catch(() => {}),
    rawJoinCol.deleteMany({}).catch(() => {}),
  ]);

  const seedDocs = [];
  for (let i = 0; i < 50; i++) {
    seedDocs.push({
      _id: `doc_${i}`,
      kind: 'small',
      seq: i,
      group: i % 5,
      name: `User_${i}`,
      active: true,
    });
  }
  seedDocs.push({
    _id: 'large_doc',
    kind: 'large',
    name: 'Large Payload (~5KB)',
    tags: Array.from({ length: 100 }, (_, i) => `tag_${i}`),
    items: Array.from({ length: 40 }, (_, i) => ({
      idx: i,
      payload: 'x'.repeat(80),
      active: i % 2 === 0,
    })),
  });
  seedDocs.push({
    _id: 'xlarge_doc',
    kind: 'xlarge',
    name: 'Extra Large Payload (~20KB)',
    records: Array.from({ length: 120 }, (_, i) => ({
      id: `rec_${i}`,
      region: i % 2 === 0 ? 'us-east-1' : 'eu-west-1',
      status: 'confirmed',
      notes: 'mongo-cache-compressible-payload-data-'.repeat(3),
    })),
  });
  await rawCol.insertMany(seedDocs);
  await rawJoinCol.insertMany([
    { _id: 0, label: 'Group Zero' },
    { _id: 1, label: 'Group One' },
    { _id: 2, label: 'Group Two' },
    { _id: 3, label: 'Group Three' },
    { _id: 4, label: 'Group Four' },
  ]);
  console.log(`Seeded ${seedDocs.length + 5} documents.\n`);

  const rows100Seq = [];
  const rows100Conc = [];
  const rows10k = [];
  const rows50kHead = [];
  const rows50kCache = [];
  const rowsModes = [];
  const totalErrors = {};

  const track = (label, res) => {
    if (res.errors > 0) totalErrors[label] = res.errors;
    return res;
  };

  // ── 1. 100 tx (Sequential) ────────────────────────────────────────────────
  console.log('1/5 Running 100 tx (Sequential)...');
  {
    const r = track('100s_raw_small', await runSequential(100, () => rawCol.findOne({ _id: 'doc_0' })));
    const c = track('100s_mc_small', await runSequential(100, () => cachedCol.findOne({ _id: 'doc_0' })));
    const nc = track('100s_nc_small', await runSequential(100, () => cachedCol.findOne({ _id: 'doc_0' }, { clone: false })));
    rows100Seq.push(row12('`findOne` (small doc, 1-arg)', r, c, nc));
  }
  {
    const r = track('100s_raw_5k', await runSequential(100, () => rawCol.findOne({ _id: 'large_doc' })));
    const c = track('100s_mc_5k', await runSequential(100, () => cachedCol.findOne({ _id: 'large_doc' })));
    const nc = track('100s_nc_5k', await runSequential(100, () => cachedCol.findOne({ _id: 'large_doc' }, { clone: false })));
    rows100Seq.push(row12('`findOne` (~5KB doc)', r, c, nc));
  }
  {
    const r = track('100s_raw_20k', await runSequential(100, () => rawCol.findOne({ _id: 'xlarge_doc' })));
    const c = track('100s_mc_20k', await runSequential(100, () => cachedCol.findOne({ _id: 'xlarge_doc' })));
    const nc = track('100s_nc_20k', await runSequential(100, () => cachedCol.findOne({ _id: 'xlarge_doc' }, { clone: false })));
    rows100Seq.push(row12('`findOne` (~20KB doc)', r, c, nc));
  }
  {
    const r = track('100s_raw_find20', await runSequential(100, () => rawCol.find({ kind: 'small' }).sort({ seq: 1 }).limit(20).toArray()));
    const c = track('100s_mc_find20', await runSequential(100, () => cachedCol.find({ kind: 'small' }).sort({ seq: 1 }).limit(20).toArray()));
    const nc = track('100s_nc_find20', await runSequential(100, () => cachedCol.find({ kind: 'small' }, { clone: false }).sort({ seq: 1 }).limit(20).toArray()));
    rows100Seq.push(row12('`find().sort().limit(20).toArray()`', r, c, nc));
  }
  {
    const r = track('100s_raw_map', await runSequential(100, () => rawCol.find({ kind: 'small' }).sort({ seq: 1 }).limit(20).map((d) => d.name).toArray()));
    const c = track('100s_mc_map', await runSequential(100, () => cachedCol.find({ kind: 'small' }).sort({ seq: 1 }).limit(20).map((d) => d.name).toArray()));
    rows100Seq.push(row12('`find().map().toArray()`', r, c));
  }
  {
    const r = track('100s_raw_count', await runSequential(100, () => rawCol.countDocuments({ kind: 'small' })));
    const c = track('100s_mc_count', await runSequential(100, () => cachedCol.countDocuments({ kind: 'small' })));
    rows100Seq.push(row12('`countDocuments`', r, c));
  }
  {
    const r = track('100s_raw_est', await runSequential(100, () => rawCol.estimatedDocumentCount()));
    const c = track('100s_mc_est', await runSequential(100, () => cachedCol.estimatedDocumentCount()));
    rows100Seq.push(row12('`estimatedDocumentCount`', r, c));
  }
  {
    const r = track('100s_raw_dist', await runSequential(100, () => rawCol.distinct('group', { kind: 'small' })));
    const c = track('100s_mc_dist', await runSequential(100, () => cachedCol.distinct('group', { kind: 'small' })));
    rows100Seq.push(row12('`distinct`', r, c));
  }
  {
    const pipe = [{ $match: { kind: 'small' } }, { $group: { _id: '$group', total: { $sum: '$seq' } } }, { $sort: { _id: 1 } }];
    const r = track('100s_raw_agg', await runSequential(100, () => rawCol.aggregate(pipe).toArray()));
    const c = track('100s_mc_agg', await runSequential(100, () => cachedCol.aggregate(pipe).toArray()));
    rows100Seq.push(row12('`aggregate` (`$match`+`$group`+`$sort`)', r, c));
  }
  {
    const pipe = [
      { $match: { _id: 'doc_1' } },
      { $lookup: { from: joinColName, localField: 'group', foreignField: '_id', as: 'groupInfo' } },
    ];
    const r = track('100s_raw_lookup', await runSequential(100, () => rawCol.aggregate(pipe).toArray()));
    const c = track('100s_mc_lookup', await runSequential(100, () => cachedCol.aggregate(pipe).toArray()));
    rows100Seq.push(row12('`aggregate` (`$lookup` join)', r, c));
  }

  // ── 2. 100 tx (Concurrent = 25 & Stampede) ────────────────────────────────
  console.log('2/5 Running 100 tx (Concurrent=25 + Cold Stampede)...');
  {
    const r = track('100c_raw_small', await runConcurrent(100, 25, (i) => rawCol.findOne({ _id: `doc_${i % 20}` })));
    const c = track('100c_mc_small', await runConcurrent(100, 25, (i) => cachedCol.findOne({ _id: `doc_${i % 20}` })));
    const nc = track('100c_nc_small', await runConcurrent(100, 25, (i) => cachedCol.findOne({ _id: `doc_${i % 20}` }, { clone: false })));
    rows100Conc.push(row12('`findOne` (20 hot keys)', r, c, nc));
  }
  {
    const r = track('100c_raw_find20', await runConcurrent(100, 25, () => rawCol.find({ kind: 'small' }).limit(20).toArray()));
    const c = track('100c_mc_find20', await runConcurrent(100, 25, () => cachedCol.find({ kind: 'small' }).limit(20).toArray()));
    const nc = track('100c_nc_find20', await runConcurrent(100, 25, () => cachedCol.find({ kind: 'small' }, { clone: false }).limit(20).toArray()));
    rows100Conc.push(row12('`find().limit(20).toArray()`', r, c, nc));
  }
  {
    // Cold thundering-herd stampede: clear cache, fire 100 concurrent misses on 1 key
    cachedClient.clearCache();
    const r = track('100c_raw_stampede', await runConcurrent(100, 100, () => rawCol.findOne({ _id: 'large_doc' }), 0));
    cachedClient.clearCache();
    const c = track('100c_mc_stampede', await runConcurrent(100, 100, () => cachedCol.findOne({ _id: 'large_doc' }), 0));
    rows100Conc.push(row12('Cold Stampede (`100` concurrent misses on 1 key)', r, c));
  }

  // ── 3. 10,000 tx (Concurrent = 150) ───────────────────────────────────────
  console.log('3/5 Running 10,000 tx (Concurrent=150)...');
  {
    const r = track('10k_raw_small', await runConcurrent(10_000, 150, (i) => rawCol.findOne({ _id: `doc_${i % 50}` }), 10, 'raw 10k findOne'));
    const c = track('10k_mc_small', await runConcurrent(10_000, 150, (i) => cachedCol.findOne({ _id: `doc_${i % 50}` }), 10));
    const nc = track('10k_nc_small', await runConcurrent(10_000, 150, (i) => cachedCol.findOne({ _id: `doc_${i % 50}` }, { clone: false }), 10));
    rows10k.push(row12('`findOne` (50 small docs, 1-arg)', r, c, nc));
  }
  {
    const r = track('10k_raw_5k', await runConcurrent(10_000, 150, () => rawCol.findOne({ _id: 'large_doc' }), 10, 'raw 10k 5KB'));
    const c = track('10k_mc_5k', await runConcurrent(10_000, 150, () => cachedCol.findOne({ _id: 'large_doc' }), 10));
    const nc = track('10k_nc_5k', await runConcurrent(10_000, 150, () => cachedCol.findOne({ _id: 'large_doc' }, { clone: false }), 10));
    rows10k.push(row12('`findOne` (~5KB doc)', r, c, nc));
  }
  {
    const r = track('10k_raw_find20', await runConcurrent(10_000, 150, () => rawCol.find({ kind: 'small' }).sort({ seq: 1 }).limit(20).toArray(), 10, 'raw 10k find20'));
    const c = track('10k_mc_find20', await runConcurrent(10_000, 150, () => cachedCol.find({ kind: 'small' }).sort({ seq: 1 }).limit(20).toArray(), 10));
    const nc = track('10k_nc_find20', await runConcurrent(10_000, 150, () => cachedCol.find({ kind: 'small' }, { clone: false }).sort({ seq: 1 }).limit(20).toArray(), 10));
    rows10k.push(row12('`find().sort().limit(20).toArray()`', r, c, nc));
  }
  {
    const r = track('10k_raw_count', await runConcurrent(10_000, 150, () => rawCol.countDocuments({ kind: 'small' }), 10, 'raw 10k count'));
    const c = track('10k_mc_count', await runConcurrent(10_000, 150, () => cachedCol.countDocuments({ kind: 'small' }), 10));
    rows10k.push(row12('`countDocuments`', r, c));
  }
  {
    const r = track('10k_raw_dist', await runConcurrent(10_000, 150, () => rawCol.distinct('group', { kind: 'small' }), 10, 'raw 10k distinct'));
    const c = track('10k_mc_dist', await runConcurrent(10_000, 150, () => cachedCol.distinct('group', { kind: 'small' }), 10));
    rows10k.push(row12('`distinct`', r, c));
  }
  {
    const pipe = [{ $match: { kind: 'small' } }, { $group: { _id: '$group', total: { $sum: '$seq' } } }, { $sort: { _id: 1 } }];
    const r = track('10k_raw_agg', await runConcurrent(10_000, 150, () => rawCol.aggregate(pipe).toArray(), 10, 'raw 10k agg'));
    const c = track('10k_mc_agg', await runConcurrent(10_000, 150, () => cachedCol.aggregate(pipe).toArray(), 10));
    rows10k.push(row12('`aggregate` (`$match`+`$group`+`$sort`)', r, c));
  }
  {
    const r = track(
      '10k_raw_mixed',
      await runConcurrent(
        10_000,
        150,
        (i) => (i % 50 === 0
          ? rawCol.updateOne({ _id: `doc_${i % 50}` }, { $inc: { seq: 1 } })
          : rawCol.findOne({ _id: `doc_${i % 50}` })),
        10,
        'raw 10k mixed 98/2'
      )
    );
    const c = track(
      '10k_mc_mixed',
      await runConcurrent(
        10_000,
        150,
        (i) => (i % 50 === 0
          ? cachedCol.updateOne({ _id: `doc_${i % 50}` }, { $inc: { seq: 1 } })
          : cachedCol.findOne({ _id: `doc_${i % 50}` })),
        10,
        'mc 10k mixed 98/2'
      )
    );
    rows10k.push(row12('Mixed 98% `findOne` / 2% `updateOne`', r, c));

    const rRot = track(
      '10k_raw_mixed_rot',
      await runConcurrent(
        10_000,
        150,
        (i) => (i % 50 === 0
          ? rawCol.updateOne({ _id: `doc_${Math.floor(i / 50) % 50}` }, { $inc: { seq: 1 } })
          : rawCol.findOne({ _id: `doc_${i % 50}` })),
        10,
        'raw 10k mixed 98/2 rot'
      )
    );
    const cRot = track(
      '10k_mc_mixed_rot',
      await runConcurrent(
        10_000,
        150,
        (i) => (i % 50 === 0
          ? cachedCol.updateOne({ _id: `doc_${Math.floor(i / 50) % 50}` }, { $inc: { seq: 1 } })
          : cachedCol.findOne({ _id: `doc_${i % 50}` })),
        10,
        'mc 10k mixed 98/2 rot'
      )
    );
    rows10k.push(row12('Mixed 98% `findOne` / 2% `updateOne` (rotating `_id`s)', rRot, cRot));

    const rWt = track(
      '10k_raw_mixed_wt',
      await runConcurrent(
        10_000,
        150,
        (i) => (i % 20 === 0
          ? rawCol.findOneAndUpdate({ _id: `doc_${Math.floor(i / 20) % 50}` }, { $inc: { seq: 1 } }, { returnDocument: 'after' })
          : rawCol.findOne({ _id: `doc_${i % 50}` })),
        10,
        'raw 10k mixed 95/5 wt'
      )
    );
    const cWt = track(
      '10k_mc_mixed_wt',
      await runConcurrent(
        10_000,
        150,
        (i) => (i % 20 === 0
          ? cachedCol.findOneAndUpdate({ _id: `doc_${Math.floor(i / 20) % 50}` }, { $inc: { seq: 1 } }, { returnDocument: 'after' })
          : cachedCol.findOne({ _id: `doc_${i % 50}` })),
        10,
        'mc 10k mixed 95/5 wt'
      )
    );
    rows10k.push(row12('Mixed 95% `findOne` / 5% `findOneAndUpdate(after)` (rotating `_id`s)', rWt, cWt));
  }

  // ── 4. 50,000 tx (Concurrent = 200 — Max Scale) ───────────────────────────
  console.log('4/5 Running 50,000 tx (Concurrent=200)...');
  {
    const r = track('50k_raw_small', await runConcurrent(50_000, 200, (i) => rawCol.findOne({ _id: `doc_${i % 50}` }), 20, 'raw 50k findOne'));
    const c = track('50k_mc_small', await runConcurrent(50_000, 200, (i) => cachedCol.findOne({ _id: `doc_${i % 50}` }), 20));
    const nc = track('50k_nc_small', await runConcurrent(50_000, 200, (i) => cachedCol.findOne({ _id: `doc_${i % 50}` }, { clone: false }), 20));
    rows50kHead.push(row12('`findOne` (50 small docs, `metrics: true`)', r, c, nc));

    const fClone = track('50k_fast_small', await runConcurrent(50_000, 200, (i) => fastCol.findOne({ _id: `doc_${i % 50}` }), 20));
    const fNoClone = track('50k_fast_nc', await runConcurrent(50_000, 200, (i) => fastCol.findOne({ _id: `doc_${i % 50}` }, { clone: false }), 20));
    rows50kHead.push(row12('`findOne` (50 small docs, `metrics: false` fast path)', r, fClone, fNoClone));
  }
  {
    const c = track('50k_mc_5k', await runConcurrent(50_000, 200, () => cachedCol.findOne({ _id: 'large_doc' }), 20));
    const nc = track('50k_nc_5k', await runConcurrent(50_000, 200, () => cachedCol.findOne({ _id: 'large_doc' }, { clone: false }), 20));
    rows50kCache.push(rowCacheOnly('`findOne` (~5KB doc)', 50_000, c, nc));
  }
  {
    const c = track('50k_mc_20k', await runConcurrent(50_000, 200, () => cachedCol.findOne({ _id: 'xlarge_doc' }), 20));
    const nc = track('50k_nc_20k', await runConcurrent(50_000, 200, () => cachedCol.findOne({ _id: 'xlarge_doc' }, { clone: false }), 20));
    rows50kCache.push(rowCacheOnly('`findOne` (~20KB doc)', 50_000, c, nc));
  }
  {
    const c = track('50k_mc_find20', await runConcurrent(50_000, 200, () => cachedCol.find({ kind: 'small' }).sort({ seq: 1 }).limit(20).toArray(), 20));
    const nc = track('50k_nc_find20', await runConcurrent(50_000, 200, () => cachedCol.find({ kind: 'small' }, { clone: false }).sort({ seq: 1 }).limit(20).toArray(), 20));
    rows50kCache.push(rowCacheOnly('`find().sort().limit(20).toArray()`', 50_000, c, nc));
  }
  {
    const c = track('50k_mc_count', await runConcurrent(50_000, 200, () => cachedCol.countDocuments({ kind: 'small' }), 20));
    rows50kCache.push(rowCacheOnly('`countDocuments`', 50_000, c));
  }
  {
    const c = track('50k_mc_est', await runConcurrent(50_000, 200, () => cachedCol.estimatedDocumentCount(), 20));
    rows50kCache.push(rowCacheOnly('`estimatedDocumentCount`', 50_000, c));
  }
  {
    const c = track('50k_mc_dist', await runConcurrent(50_000, 200, () => cachedCol.distinct('group', { kind: 'small' }), 20));
    rows50kCache.push(rowCacheOnly('`distinct`', 50_000, c));
  }
  {
    const pipe = [{ $match: { kind: 'small' } }, { $group: { _id: '$group', total: { $sum: '$seq' } } }, { $sort: { _id: 1 } }];
    const c = track('50k_mc_agg', await runConcurrent(50_000, 200, () => cachedCol.aggregate(pipe).toArray(), 20));
    rows50kCache.push(rowCacheOnly('`aggregate` (`$match`+`$group`+`$sort`)', 50_000, c));
  }
  {
    const pipe = [
      { $match: { _id: 'doc_1' } },
      { $lookup: { from: joinColName, localField: 'group', foreignField: '_id', as: 'groupInfo' } },
    ];
    const c = track('50k_mc_lookup', await runConcurrent(50_000, 200, () => cachedCol.aggregate(pipe).toArray(), 20));
    rows50kCache.push(rowCacheOnly('`aggregate` (`$lookup` join)', 50_000, c));
  }

  // ── 5. Storage & Compression Matrix (10,000 tx across 5KB + 20KB docs) ────
  console.log('5/5 Running Storage & Compression Mode Matrix (10,000 tx)...');
  const modeConfigs = [
    { label: '`memory` + `none`', cache: { storage: 'memory', compression: 'none', maxMemoryMb: 64 } },
    { label: '`memory` + `lz4`', cache: { storage: 'memory', compression: 'lz4', compressMinBytes: 256, maxMemoryMb: 64 } },
    { label: '`memory` + `zstd`', cache: { storage: 'memory', compression: 'zstd', compressMinBytes: 256, maxMemoryMb: 64 } },
    { label: '`disk` (`maxMemoryMb: 0`) + `none`', cache: { storage: 'disk', maxMemoryMb: 0, maxDiskMb: 128, compression: 'none' } },
    { label: '`disk` (`maxMemoryMb: 0`) + `lz4`', cache: { storage: 'disk', maxMemoryMb: 0, maxDiskMb: 128, compression: 'lz4', compressMinBytes: 256 } },
    { label: '`disk` (`maxMemoryMb: 0`) + `zstd`', cache: { storage: 'disk', maxMemoryMb: 0, maxDiskMb: 128, compression: 'zstd', compressMinBytes: 256 } },
    { label: '`hybrid` (`1MB RAM` + Disk) + `lz4`', cache: { storage: 'hybrid', maxMemoryMb: 1, maxDiskMb: 128, compression: 'lz4', compressMinBytes: 256 } },
    { label: '`hybrid` (`1MB RAM` + Disk) + `zstd`', cache: { storage: 'hybrid', maxMemoryMb: 1, maxDiskMb: 128, compression: 'zstd', compressMinBytes: 256 } },
  ];

  for (const mc of modeConfigs) {
    const cli = new CachedClient(MONGO_URI, {
      maxPoolSize: 30,
      serverSelectionTimeoutMS: 15_000,
      cache: { defaultTtlMs: 300_000, metrics: true, ...mc.cache },
    });
    await cli.connect();
    const col = cli.db(DB_NAME).collection(colName);
    // Warm both 5KB and 20KB docs
    await col.findOne({ _id: 'large_doc' });
    await col.findOne({ _id: 'xlarge_doc' });

    const res = track(
      `mode_${mc.label}`,
      await runConcurrent(10_000, 100, (i) => col.findOne({ _id: i % 2 === 0 ? 'large_doc' : 'xlarge_doc' }), 10)
    );
    const st = cli.cacheStats().store;
    rowsModes.push(
      `| ${mc.label} | ${fmtMs(res.totalMs)} | ${fmtOps(res.opsPerSec)} | ${fmtMs(res.p50)} | ${fmtMs(res.p99)} ` +
      `| ${fmtBytes(st.estimatedMemoryBytes)} | ${fmtBytes(st.diskBytes)} | ${st.ramEntryCount} / ${st.diskEntryCount} |`
    );
    await cli.close();
  }

  const finalStats = cachedClient.cacheStats();

  await Promise.all([
    rawCol.drop().catch(() => {}),
    rawJoinCol.drop().catch(() => {}),
  ]);
  await Promise.all([driverClient.close(), cachedClient.close(), fastClient.close()]);

  const md = `# mongocache Live Benchmark Results (Azure Cosmos DB for MongoDB)

- **Target Cluster:** \`${host}\` (TLS + \`SCRAM-SHA-256\`, \`retrywrites=false\`)
- **Runtime:** Node.js \`${process.version}\` on \`${process.platform} ${process.arch}\`
- **Cache Engine:** \`mongocache\` C++20 N-API engine (\`WyHash-128\` + \`MCBIN\` + \`LZ4 v1.10.0\` + \`Zstd v1.5.7\` + NVMe disk slab)
- **Driver:** Official \`mongodb\` v6.22.0 (\`maxPoolSize: 250\`, \`minPoolSize: 20\`)
- **Recorded Errors:** ${Object.keys(totalErrors).length === 0 ? '0 errors across all runs' : `\`${JSON.stringify(totalErrors)}\``}
- **Timestamp (UTC):** ${new Date().toISOString()}

---

## 1. 100 Transactions (Sequential — Single-Client WAN Latency)

| Operation | Raw Total | Raw Ops/s | Raw p50 | Raw p99 | Cache Total (\`clone: true\`) | Cache Ops/s | Cache p50 | Cache p99 | Cache Total (\`clone: false\`) | No-Clone Ops/s | Speedup (\`clone\` / \`no-clone\`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${rows100Seq.join('\n')}

---

## 2. 100 Transactions (Concurrent = 25 & 100-Way Cold Stampede)

| Operation | Raw Total | Raw Ops/s | Raw p50 | Raw p99 | Cache Total (\`clone: true\`) | Cache Ops/s | Cache p50 | Cache p99 | Cache Total (\`clone: false\`) | No-Clone Ops/s | Speedup (\`clone\` / \`no-clone\`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${rows100Conc.join('\n')}

---

## 3. 10,000 Transactions (Concurrent = 150)

| Operation | Raw Total | Raw Ops/s | Raw p50 | Raw p99 | Cache Total (\`clone: true\`) | Cache Ops/s | Cache p50 | Cache p99 | Cache Total (\`clone: false\`) | No-Clone Ops/s | Speedup (\`clone\` / \`no-clone\`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${rows10k.join('\n')}

---

## 4. 50,000 Transactions (Concurrent = 200 — Max Scale)

### Head-to-Head (Raw Driver vs. \`mongocache\`)

| Operation | Raw Total | Raw Ops/s | Raw p50 | Raw p99 | Cache Total (\`clone: true\`) | Cache Ops/s | Cache p50 | Cache p99 | Cache Total (\`clone: false\`) | No-Clone Ops/s | Speedup (\`clone\` / \`no-clone\`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${rows50kHead.join('\n')}

### Additional 50,000-Transaction Workloads (\`mongocache\`)

| Operation | Transactions | Cache Total (\`clone: true\`) | Cache Ops/s | Cache p50 | Cache p99 | Cache Total (\`clone: false\`) | No-Clone Ops/s |
|---|---:|---:|---:|---:|---:|---:|---:|
${rows50kCache.join('\n')}

---

## 5. Compression & Storage Mode Matrix (10,000 tx on 5KB + 20KB Docs, \`clone: true\`)

| Mode (\`storage\` + \`compression\`) | Total Time | Ops/s | p50 | p99 | RAM Used | Disk Used | Entries (RAM / Disk) |
|---|---:|---:|---:|---:|---:|---:|---:|
${rowsModes.join('\n')}

---

## 6. Cache Engine Snapshot at End of Run

\`\`\`json
${JSON.stringify(finalStats, null, 2)}
\`\`\`
`;

  const outPath = path.join(__dirname, '..', 'BENCHMARKS.md');
  fs.writeFileSync(outPath, md, 'utf8');
  console.log(`\nSaved benchmark report to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
