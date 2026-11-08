'use strict';

/**
 * bench/run.js
 *
 * Benchmarks for mongocache vs raw driver.
 *
 * Run with: node bench/run.js
 *
 * What is measured:
 *   - Hit latency (cached findOne)
 *   - Miss latency (non-cached findOne vs raw driver)
 *   - Throughput under 50 concurrent reads
 *   - Clone overhead for a large document
 *
 * Setup:
 *   MONGO_URI environment variable must point to a running MongoDB instance.
 *   Defaults to mongodb://localhost:27017/bench_test
 */

const { MongoClient: DriverClient } = require('mongodb');
const { MongoClient: CachedClient } = require('../src/index');

const MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost:27017/bench_test';
const DB_NAME = 'bench_test';
const COL_NAME = 'bench_docs';
const ITERATIONS = 1_000;
const CONCURRENCY = 50;

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = sorted.reduce((s, v) => s + v, 0) / sorted.length;
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  const p99 = sorted[Math.floor(sorted.length * 0.99)];
  return { mean: mean.toFixed(3), p50: p50.toFixed(3), p95: p95.toFixed(3), p99: p99.toFixed(3) };
}

async function bench(label, fn, iters) {
  // Warmup
  for (let i = 0; i < 10; i++) await fn();

  const samples = [];
  for (let i = 0; i < iters; i++) {
    const t = performance.now();
    await fn();
    samples.push(performance.now() - t);
  }
  const s = stats(samples);
  console.log(`  ${label.padEnd(45)} mean=${s.mean}ms  p50=${s.p50}ms  p95=${s.p95}ms  p99=${s.p99}ms`);
  return samples;
}

async function benchConcurrent(label, fn, iters, concurrency) {
  // Warmup
  await Promise.all(Array.from({ length: 5 }, () => fn()));

  const batches = Math.floor(iters / concurrency);
  const samples = [];
  for (let b = 0; b < batches; b++) {
    const t = performance.now();
    await Promise.all(Array.from({ length: concurrency }, () => fn()));
    samples.push((performance.now() - t) / concurrency);
  }
  const s = stats(samples);
  console.log(`  ${label.padEnd(45)} mean=${s.mean}ms  p50=${s.p50}ms  p95=${s.p95}ms  p99=${s.p99}ms`);
}

async function main() {
  let mongod = null;
  let uri = process.env.MONGO_URI;

  if (!uri) {
    try {
      const { MongoMemoryServer } = require('mongodb-memory-server');
      console.log('No MONGO_URI provided. Starting in-memory MongoDB for benchmark...');
      mongod = await MongoMemoryServer.create();
      uri = mongod.getUri();
    } catch {
      uri = 'mongodb://localhost:27017/bench_test';
    }
  }

  console.log('\n=== mongocache benchmarks ===');
  console.log(`MongoDB: ${uri}`);
  console.log(`Node.js: ${process.version}`);
  console.log(`Date: ${new Date().toISOString()}\n`);

  // Connect clients
  const driverClient = new DriverClient(uri);
  const cachedClient = new CachedClient(uri, {
    cache: {
      defaultTtlMs: 60_000,
      maxEntries: 10_000,
      maxMemoryMb: 128,
    },
  });

  await driverClient.connect();
  await cachedClient.connect();

  const driverDb = driverClient.db(DB_NAME);
  const cachedDb = cachedClient.db(DB_NAME);
  const driverCol = driverDb.collection(COL_NAME);
  const cachedCol = cachedDb.collection(COL_NAME);

  // Setup: seed data
  await driverCol.drop().catch(() => {});
  const smallDoc = { _id: 'bench_small', name: 'Alice', age: 30, role: 'admin' };
  const largeDoc = {
    _id: 'bench_large',
    name: 'Large Document',
    tags: Array.from({ length: 100 }, (_, i) => `tag_${i}`),
    data: Array.from({ length: 50 }, (_, i) => ({ key: `field_${i}`, value: 'x'.repeat(100) })),
  };
  await driverCol.insertMany([smallDoc, largeDoc]);

  console.log('--- findOne latency (small document) ---');
  await bench('raw driver  (network + query)', () => driverCol.findOne({ _id: 'bench_small' }), ITERATIONS);
  // Warm the cache
  await cachedCol.findOne({ _id: 'bench_small' });
  await bench('mongocache  (cache miss)', () => {
    cachedClient.clearCache();
    return cachedCol.findOne({ _id: 'bench_small' });
  }, Math.floor(ITERATIONS / 10));
  await cachedCol.findOne({ _id: 'bench_small' }); // re-warm
  await bench('mongocache  (cache HIT)', () => cachedCol.findOne({ _id: 'bench_small' }), ITERATIONS);

  console.log('\n--- findOne latency (large document, clone overhead) ---');
  await bench('raw driver  (large doc)', () => driverCol.findOne({ _id: 'bench_large' }), Math.floor(ITERATIONS / 5));
  await cachedCol.findOne({ _id: 'bench_large' }); // warm
  await bench('mongocache  (cache HIT, with clone)', () => cachedCol.findOne({ _id: 'bench_large' }), Math.floor(ITERATIONS / 5));
  await bench('mongocache  (cache HIT, no clone)', () => cachedCol.findOne({ _id: 'bench_large' }, { clone: false }), Math.floor(ITERATIONS / 5));

  console.log('\n--- find().toArray() throughput ---');
  await driverCol.insertMany(Array.from({ length: 100 }, (_, i) => ({ seq: i, type: 'bench' })));
  await bench('raw driver  find().toArray() 100 docs', () => driverCol.find({ type: 'bench' }).toArray(), Math.floor(ITERATIONS / 10));
  await cachedCol.find({ type: 'bench' }).toArray(); // warm
  await bench('mongocache  find().toArray() HIT',  () => cachedCol.find({ type: 'bench' }).toArray(), Math.floor(ITERATIONS / 5));

  console.log(`\n--- concurrent reads (${CONCURRENCY} at once) ---`);
  await benchConcurrent('raw driver  concurrent findOne', () => driverCol.findOne({ _id: 'bench_small' }), ITERATIONS, CONCURRENCY);
  await benchConcurrent('mongocache  concurrent findOne HIT', () => cachedCol.findOne({ _id: 'bench_small' }), ITERATIONS, CONCURRENCY);

  console.log('\n--- cache stats ---');
  const cacheStats = cachedClient.cacheStats();
  console.log(`  hits:    ${cacheStats.hits}`);
  console.log(`  misses:  ${cacheStats.misses}`);
  console.log(`  hitRate: ${cacheStats.hitRate !== null ? (cacheStats.hitRate * 100).toFixed(1) + '%' : 'n/a'}`);
  console.log(`  entries: ${cacheStats.store.entryCount}`);
  console.log(`  memory:  ${(cacheStats.store.estimatedMemoryBytes / 1024).toFixed(1)} KB`);

  // Cleanup
  await driverCol.drop().catch(() => {});
  await driverClient.close();
  await cachedClient.close();
  if (mongod) await mongod.stop();

  console.log('\nDone.\n');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
