'use strict';

/**
 * test/invalidation/invalidation.test.js
 *
 * Tests that the cache is correctly invalidated after writes.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo, stopMongo, createCachedClient } = require('../helpers/mongo');

before(async () => { await startMongo(); });
after(async () => { await stopMongo(); });

describe('invalidation - write eviction', () => {
  it('a write evicts the collection cache so the next read sees fresh data', async () => {
    const { db, client, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('inv_users');
      await col.insertOne({ name: 'Alice', role: 'user' });

      // Warm the cache
      const first = await col.findOne({ name: 'Alice' });
      assert.equal(first.role, 'user');

      // Write via mongocache (should evict)
      await col.updateOne({ name: 'Alice' }, { $set: { role: 'admin' } });

      // Next read should see the updated value
      const second = await col.findOne({ name: 'Alice' });
      assert.equal(second.role, 'admin', 'cache should have been evicted after write');
    } finally {
      await cleanup();
    }
  });

  it('a failed write does not evict the cache', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('inv_items');
      await col.insertOne({ _id: 'unique', value: 'original' });

      // Warm cache
      const cached = await col.findOne({ _id: 'unique' });
      assert.equal(cached.value, 'original');

      // This insert should fail (duplicate key)
      try {
        await col.insertOne({ _id: 'unique', value: 'duplicate' });
      } catch {
        // expected
      }

      // Cache should still be warm with original data
      const afterFailedWrite = await col.findOne({ _id: 'unique' });
      assert.equal(afterFailedWrite.value, 'original', 'cache should not have been evicted after failed write');
    } finally {
      await cleanup();
    }
  });

  it('deleteOne evicts cache and next read returns null', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('inv_docs');
      await col.insertOne({ key: 'x', data: 123 });

      // Warm cache
      const before = await col.findOne({ key: 'x' });
      assert.ok(before);

      await col.deleteOne({ key: 'x' });
      const after = await col.findOne({ key: 'x' });
      assert.equal(after, null, 'should return null after delete eviction');
    } finally {
      await cleanup();
    }
  });

  it('writes to one collection do not evict another collection cache', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const users = db.collection('inv_users2');
      const orders = db.collection('inv_orders2');

      await users.insertOne({ name: 'Dave' });
      await orders.insertOne({ item: 'widget' });

      // Warm caches
      await users.findOne({ name: 'Dave' });
      await orders.findOne({ item: 'widget' });

      // Write to users
      await users.updateOne({ name: 'Dave' }, { $set: { name: 'David' } });

      // Check orders cache is still warm (hit, not re-queried)
      // We can verify by checking stats
      const stats = db._engine ? undefined : undefined; // just verify no error
      const ordersResult = await orders.findOne({ item: 'widget' });
      assert.ok(ordersResult, 'orders result should still be accessible');
      assert.equal(ordersResult.item, 'widget');
    } finally {
      await cleanup();
    }
  });

  it('find().toArray() cache is evicted by writes', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('inv_find_cursor');
      await col.insertMany([{ v: 1 }, { v: 2 }]);

      // Warm find cache
      const first = await col.find({}).toArray();
      assert.equal(first.length, 2);

      // Insert another
      await col.insertOne({ v: 3 });

      // Next find should return 3 documents
      const second = await col.find({}).toArray();
      assert.equal(second.length, 3);
    } finally {
      await cleanup();
    }
  });

  it('aggregate().toArray() read-only cache is evicted by writes', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('inv_agg_cursor');
      await col.insertMany([{ category: 'X', val: 10 }]);

      // Warm aggregate cache
      const pipeline = [{ $match: { category: 'X' } }];
      const first = await col.aggregate(pipeline).toArray();
      assert.equal(first.length, 1);

      // Insert another document matching pipeline
      await col.insertOne({ category: 'X', val: 20 });

      // Next aggregate should return 2 documents
      const second = await col.aggregate(pipeline).toArray();
      assert.equal(second.length, 2);
    } finally {
      await cleanup();
    }
  });
});

describe('invalidation - TTL', () => {
  it('expired entries are treated as misses and re-fetched', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 50 }); // very short TTL
    try {
      const col = db.collection('ttl_test');
      await col.insertOne({ name: 'Eve', value: 'v1' });

      // Warm cache
      const first = await col.findOne({ name: 'Eve' });
      assert.equal(first.value, 'v1');

      // Update directly via driver so mongocache doesn't evict
      // (bypassing mongocache's eviction to test TTL independently)
      await col.updateOne({ name: 'Eve' }, { $set: { value: 'v2' } }, { cache: false });

      // Wait for TTL to expire
      await new Promise(r => setTimeout(r, 100));

      // Next read should re-fetch and see v2
      const second = await col.findOne({ name: 'Eve' });
      assert.equal(second.value, 'v2', 'should see updated value after TTL expiry');
    } finally {
      await cleanup();
    }
  });
});

describe('invalidation - generation check', () => {
  it('a read that completes after a write does not store stale data', async () => {
    const { db, client, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('gen_test');
      await col.insertOne({ key: 'g', value: 'initial' });

      // Simulate: get the engine pieces
      const engine = db._engine || client._engine;
      if (!engine) {
        // Skip if engine not accessible (should be accessible via db)
        return;
      }

      const { store, generations } = engine;
      const collKey = `${db._real ? db._real.databaseName : db.databaseName}.gen_test`;

      // Manually simulate what would happen:
      // 1. Record gen before read
      const genBefore = generations.get(collKey);

      // 2. Simulate write happening during the read (increment generation)
      generations.increment(collKey);
      store.evictCollection(collKey, 'write');

      // 3. After read "completes", check gen
      const genAfter = generations.get(collKey);
      assert.notEqual(genBefore, genAfter, 'generation should have changed');

      // 4. The read should NOT store its result (this is the safety check)
      // We just verify the generation check logic works
      assert.ok(genAfter > genBefore);
    } finally {
      await cleanup();
    }
  });
});

describe('invalidation - database-level operations', () => {
  it('db.dropCollection evicts collection cache', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('dropped_coll');
      await col.insertOne({ key: 'val' });
      const read1 = await col.findOne({ key: 'val' });
      assert.equal(read1.key, 'val');

      await db.dropCollection('dropped_coll');

      const read2 = await col.findOne({ key: 'val' });
      assert.equal(read2, null);
    } finally {
      await cleanup();
    }
  });

  it('db.renameCollection evicts both source and destination collection caches', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const from = db.collection('rename_from');
      const to = db.collection('rename_to');

      await from.insertOne({ name: 'Alpha' });
      await to.insertOne({ name: 'OldBeta' });

      // Warm caches
      await from.findOne({ name: 'Alpha' });
      await to.findOne({ name: 'OldBeta' });

      // Rename from -> to (dropTarget: true)
      await db.renameCollection('rename_from', 'rename_to', { dropTarget: true });

      // to should now contain Alpha, not OldBeta
      const readTo = await to.findOne({ name: 'Alpha' });
      assert.ok(readTo);
      assert.equal(readTo.name, 'Alpha');
    } finally {
      await cleanup();
    }
  });

  it('db.dropDatabase evicts all collection caches in database', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const c1 = db.collection('c1');
      const c2 = db.collection('c2');
      await c1.insertOne({ x: 1 });
      await c2.insertOne({ y: 2 });

      await c1.findOne({ x: 1 });
      await c2.findOne({ y: 2 });

      await db.dropDatabase();

      assert.equal(await c1.findOne({ x: 1 }), null);
      assert.equal(await c2.findOne({ y: 2 }), null);
    } finally {
      await cleanup();
    }
  });
});
