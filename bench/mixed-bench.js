'use strict';

/**
 * bench/mixed-bench.js
 *
 * Targeted live benchmark for Mixed Read/Write WAN workloads (Two-Tier _id invalidation + write-through).
 * Usage: MONGO_URI="..." node bench/mixed-bench.js
 */

const { MongoClient: DriverClient } = require('mongodb');
const { MongoClient: CachedClient } = require('../src/index');

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) {
  console.error('Error: MONGO_URI environment variable is required.');
  process.exit(1);
}

const DB_NAME = 'mongocache_mixed_bench';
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

function fmtMs(ms) {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  if (ms >= 10) return `${ms.toFixed(2)}ms`;
  if (ms >= 1) return `${ms.toFixed(3)}ms`;
  if (ms >= 0.001) return `${(ms * 1000).toFixed(1)}µs`;
  return `${(ms * 1e6).toFixed(0)}ns`;
}

function fmtOps(ops) {
  if (ops >= 1000) return `${Math.round(ops).toLocaleString()}/s`;
  return `${ops.toFixed(1)}/s`;
}

function fmtSpeedup(rawTotal, cachedTotal) {
  const ratio = rawTotal / Math.max(cachedTotal, 0.0001);
  if (ratio >= 100) return `**${Math.round(ratio).toLocaleString()}x**`;
  return `**${ratio.toFixed(1)}x**`;
}

async function runConcurrent(count, concurrency, fn, warmup = 20, label = '') {
  for (let i = 0; i < warmup; i++) await fn(i);
  const samples = new Float64Array(count);
  let idx = 0;
  let errors = 0;
  let nextLog = 2500;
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
          nextLog += 2500;
          const elapsed = ((performance.now() - tStart) / 1000).toFixed(1);
          console.log(`  [progress] ${label}: ${i}/${count} (${elapsed}s, errs=${errors})`);
        }
      }
    })
  );

  return summarize(samples, performance.now() - tStart, errors);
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

async function main() {
  const host = sanitizeHost(MONGO_URI);
  console.log(`\n=== Live Mixed Read/Write Benchmark (Two-Tier _id Invalidation) ===`);
  console.log(`Target: ${host} | Node ${process.version} | ${process.platform} ${process.arch}`);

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

  await Promise.all([driverClient.connect(), cachedClient.connect()]);

  const colName = `mixed_docs_${RUN_ID}`;
  const rawDb = driverClient.db(DB_NAME);
  const cachedDb = cachedClient.db(DB_NAME);
  const rawCol = rawDb.collection(colName);
  const cachedCol = cachedDb.collection(colName);

  const seedDocs = Array.from({ length: 50 }, (_, i) => ({
    _id: `doc_${i}`,
    kind: 'small',
    seq: i,
    group: i % 5,
    name: `User ${i}`,
    active: i % 2 === 0,
    score: 100 + i,
  }));
  await rawCol.insertMany(seedDocs);
  console.log(`Seeded ${seedDocs.length} documents into ${DB_NAME}.${colName}.\n`);

  const rows = [];

  // 1. Exact live-suite.js Mixed 98/2 workload (10,000 tx, Concurrent = 150)
  console.log('1/3 Mixed 98% findOne / 2% updateOne (10,000 tx, Concurrent=150)...');
  cachedClient.resetCacheStats();
  {
    const r = await runConcurrent(
      10_000, 150,
      (i) => (i % 50 === 0
        ? rawCol.updateOne({ _id: `doc_${i % 50}` }, { $inc: { seq: 1 } })
        : rawCol.findOne({ _id: `doc_${i % 50}` })),
      50, 'raw mixed 98/2'
    );
    const c = await runConcurrent(
      10_000, 150,
      (i) => (i % 50 === 0
        ? cachedCol.updateOne({ _id: `doc_${i % 50}` }, { $inc: { seq: 1 } })
        : cachedCol.findOne({ _id: `doc_${i % 50}` })),
      50, 'mc mixed 98/2'
    );
    const st = cachedClient.cacheStats();
    console.log('  98/2 stats:', JSON.stringify({ hits: st.hits, misses: st.misses, hitRate: st.hitRate, evictions: st.evictions }));
    rows.push(row12('Mixed 98% `findOne` / 2% `updateOne`', r, c));
  }

  // 2. Rotating-_id Mixed 98/2 (writes rotate evenly across all 50 _ids!)
  console.log('2/3 Mixed 98% findOne / 2% updateOne rotating across all 50 _ids (10,000 tx, Concurrent=150)...');
  cachedClient.resetCacheStats();
  cachedClient.clearCache();
  {
    const r = await runConcurrent(
      10_000, 150,
      (i) => (i % 50 === 0
        ? rawCol.updateOne({ _id: `doc_${Math.floor(i / 50) % 50}` }, { $inc: { seq: 1 } })
        : rawCol.findOne({ _id: `doc_${i % 50}` })),
      50, 'raw mixed 98/2 rot'
    );
    const c = await runConcurrent(
      10_000, 150,
      (i) => (i % 50 === 0
        ? cachedCol.updateOne({ _id: `doc_${Math.floor(i / 50) % 50}` }, { $inc: { seq: 1 } })
        : cachedCol.findOne({ _id: `doc_${i % 50}` })),
      50, 'mc mixed 98/2 rot'
    );
    const st = cachedClient.cacheStats();
    console.log('  98/2 rotating stats:', JSON.stringify({ hits: st.hits, misses: st.misses, hitRate: st.hitRate, evictions: st.evictions }));
    rows.push(row12('Mixed 98% `findOne` / 2% `updateOne` (rotating `_id`s)', r, c));
  }

  // 3. Rotating-_id Mixed 95/5 using findOneAndUpdate({ returnDocument: 'after' }) write-through!
  console.log('3/3 Mixed 95% findOne / 5% findOneAndUpdate(after) rotating across all 50 _ids (10,000 tx, Concurrent=150)...');
  cachedClient.resetCacheStats();
  cachedClient.clearCache();
  {
    const r = await runConcurrent(
      10_000, 150,
      (i) => (i % 20 === 0
        ? rawCol.findOneAndUpdate({ _id: `doc_${Math.floor(i / 20) % 50}` }, { $inc: { seq: 1 } }, { returnDocument: 'after' })
        : rawCol.findOne({ _id: `doc_${i % 50}` })),
      50, 'raw mixed 95/5'
    );
    const c = await runConcurrent(
      10_000, 150,
      (i) => (i % 20 === 0
        ? cachedCol.findOneAndUpdate({ _id: `doc_${Math.floor(i / 20) % 50}` }, { $inc: { seq: 1 } }, { returnDocument: 'after' })
        : cachedCol.findOne({ _id: `doc_${i % 50}` })),
      50, 'mc mixed 95/5'
    );
    const st = cachedClient.cacheStats();
    console.log('  95/5 write-through stats:', JSON.stringify({ hits: st.hits, misses: st.misses, hitRate: st.hitRate, evictions: st.evictions }));
    rows.push(row12('Mixed 95% `findOne` / 5% `findOneAndUpdate(after)` (rotating `_id`s)', r, c));
  }

  console.log('\n### Markdown Rows:\n');
  for (const row of rows) console.log(row);

  await rawCol.drop().catch(() => {});
  await cachedClient.close();
  await driverClient.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
