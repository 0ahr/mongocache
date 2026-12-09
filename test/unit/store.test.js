'use strict';

/**
 * test/unit/store.test.js
 *
 * Tests for the LRU store: TTL, eviction order, memory accounting, cloning.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { Store, estimateSize } = require('../../src/engine');

function makeStore(opts = {}) {
  return new Store({
    maxMemoryBytes: opts.maxMemoryBytes ?? 10 * 1024 * 1024,
    compression: opts.compression ?? 'none',
    compressMinBytes: opts.compressMinBytes ?? 512,
    storage: opts.storage ?? 'memory',
    diskPath: opts.diskPath ?? null,
    maxDiskBytes: opts.maxDiskBytes ?? 10 * 1024 * 1024,
    metrics: null,
  });
}

describe('store - TTL', () => {
  it('returns undefined for an expired entry', async () => {
    const store = makeStore();
    store.set('k', { x: 1 }, { ttlMs: 1, collection: 'db.col' });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(store.get('k'), undefined);
  });

  it('returns entry before expiry', () => {
    const store = makeStore();
    store.set('k', { x: 1 }, { ttlMs: 60_000, collection: 'db.col' });
    const entry = store.get('k');
    assert.ok(entry);
    assert.deepEqual(entry.value, { x: 1 });
  });
});

describe('store - LRU eviction', () => {
  it('evicts least recently used when maxMemoryBytes is exceeded', () => {
    // 224B entry overhead + 5B int32 = 229B per entry -> 700B fits 3 entries
    const store = makeStore({ maxMemoryBytes: 700 });
    store.set('a', 1, { ttlMs: 60_000, collection: 'db.col' });
    store.set('b', 2, { ttlMs: 60_000, collection: 'db.col' });
    store.set('c', 3, { ttlMs: 60_000, collection: 'db.col' });
    // access 'a' to make it recently used
    store.get('a');
    // adding 'd' should evict 'b' (the least recently used)
    store.set('d', 4, { ttlMs: 60_000, collection: 'db.col' });
    assert.ok(store.get('a'), 'a should still be present');
    assert.equal(store.get('b'), undefined, 'b should have been evicted');
    assert.ok(store.get('c'), 'c should still be present');
    assert.ok(store.get('d'), 'd should be present');
  });

  it('reports correct entry count', () => {
    const store = makeStore({ maxMemoryBytes: 1024 * 1024 });
    for (let i = 0; i < 5; i++) {
      store.set(`k${i}`, i, { ttlMs: 60_000, collection: 'db.col' });
    }
    assert.equal(store.entryCount, 5);
  });
});

describe('store - collection eviction', () => {
  it('evicts all entries for a collection', () => {
    const store = makeStore();
    store.set('k1', 1, { ttlMs: 60_000, collection: 'db.users' });
    store.set('k2', 2, { ttlMs: 60_000, collection: 'db.users' });
    store.set('k3', 3, { ttlMs: 60_000, collection: 'db.orders' });
    store.evictCollection('db.users', 'write');
    assert.equal(store.get('k1'), undefined);
    assert.equal(store.get('k2'), undefined);
    assert.ok(store.get('k3'), 'orders entry should survive');
  });

  it('returns count of evicted entries', () => {
    const store = makeStore();
    store.set('k1', 1, { ttlMs: 60_000, collection: 'db.users' });
    store.set('k2', 2, { ttlMs: 60_000, collection: 'db.users' });
    const count = store.evictCollection('db.users', 'write');
    assert.equal(count, 2);
  });
});

describe('store - memory accounting', () => {
  it('tracks estimated memory bytes', () => {
    const store = makeStore();
    assert.equal(store.estimatedMemoryBytes, 0);
    store.set('k', 'hello', { ttlMs: 60_000, collection: 'db.col' });
    assert.ok(store.estimatedMemoryBytes > 0);
  });

  it('evicts entries when memory limit is exceeded', () => {
    // Tiny memory limit to trigger memory eviction
    const store = makeStore({ maxMemoryBytes: 300 });
    store.set('k1', 'x'.repeat(100), { ttlMs: 60_000, collection: 'db.col' });
    store.set('k2', 'x'.repeat(100), { ttlMs: 60_000, collection: 'db.col' });
    store.set('k3', 'x'.repeat(100), { ttlMs: 60_000, collection: 'db.col' });
    // At least some entries should have been evicted
    assert.ok(store.estimatedMemoryBytes <= 300 || store.entryCount < 3);
  });
});

describe('store - clear', () => {
  it('removes all entries', () => {
    const store = makeStore();
    store.set('k1', 1, { ttlMs: 60_000, collection: 'db.col' });
    store.set('k2', 2, { ttlMs: 60_000, collection: 'db.col' });
    store.clear();
    assert.equal(store.entryCount, 0);
    assert.equal(store.estimatedMemoryBytes, 0);
  });
});

describe('estimateSize', () => {
  it('handles primitives', () => {
    assert.ok(estimateSize(null) > 0);
    assert.ok(estimateSize(42) > 0);
    assert.ok(estimateSize('hello') > 0);
    assert.ok(estimateSize(true) > 0);
  });

  it('estimates strings proportional to length', () => {
    const short = estimateSize('ab');
    const long = estimateSize('ab'.repeat(100));
    assert.ok(long > short);
  });

  it('estimates objects larger than primitives', () => {
    assert.ok(estimateSize({ a: 1, b: 2, c: 3 }) > estimateSize(42));
  });

  it('estimates arrays by their contents', () => {
    const small = estimateSize([1, 2]);
    const big = estimateSize(new Array(100).fill('hello world'));
    assert.ok(big > small);
  });
});
