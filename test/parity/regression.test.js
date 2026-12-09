'use strict';

/**
 * test/parity/regression.test.js
 *
 * Integration tests verifying fixes for all critical driver/cache flaws:
 *   - instanceof compatibility with official mongodb classes
 *   - cursor.map() / min() / max() / explain() / raw isolation
 *   - partial cursor consumption (next() then toArray()) does not poison cache
 *   - chained AggregationCursor .match() and .out()
 *   - $lookup cross-collection invalidation
 *   - initializeOrderedBulkOp() and db.command() write invalidation
 *   - distinct(key, { cache: false }) queries documents with cache: false field
 *   - col.rename() returns a working CachedCollection
 *   - stampede metrics count 1 miss + N-1 inflightDeduplications
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const driver = require('mongodb');
const cached = require('../../src/index');
const { startMongo, stopMongo, createCachedClient } = require('../helpers/mongo');

before(async () => { await startMongo(); });
after(async () => { await stopMongo(); });

describe('regression - instanceof compatibility', () => {
  it('subclasses pass instanceof checks against official mongodb classes', async () => {
    const { client, db, cleanup } = await createCachedClient();
    try {
      const col = db.collection('inst_test');
      const fc = col.find({});
      const ac = col.aggregate([]);

      assert.ok(client instanceof driver.MongoClient);
      assert.ok(db instanceof driver.Db);
      assert.ok(col instanceof driver.Collection);
      assert.ok(fc instanceof driver.FindCursor);
      assert.ok(ac instanceof driver.AggregationCursor);

      assert.ok(client instanceof cached.MongoClient);
      assert.ok(db instanceof cached.Db);
      assert.ok(col instanceof cached.Collection);
      await fc.close();
      await ac.close();
    } finally {
      await cleanup();
    }
  });
});

describe('regression - cursor modifiers & isolation', () => {
  it('cursor.map() does not poison normal find().toArray()', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('map_test');
      await col.insertMany([{ name: 'A', v: 1 }, { name: 'B', v: 2 }]);

      const mapped = await col.find({}).sort({ v: 1 }).map((d) => d.name).toArray();
      assert.deepEqual(mapped, ['A', 'B']);

      const full = await col.find({}).sort({ v: 1 }).toArray();
      assert.equal(full.length, 2);
      assert.equal(full[0].name, 'A');
      assert.equal(full[0].v, 1);

      const mapped2 = await col.find({}).sort({ v: 1 }).map((d) => d.v * 10).toArray();
      assert.deepEqual(mapped2, [10, 20]);
    } finally {
      await cleanup();
    }
  });

  it('partial next() followed by toArray() does not poison cache', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('partial_cursor');
      await col.insertMany([{ seq: 1 }, { seq: 2 }, { seq: 3 }]);

      const cursor = col.find({}).sort({ seq: 1 });
      const first = await cursor.next();
      assert.equal(first.seq, 1);
      const rest = await cursor.toArray();
      assert.deepEqual(rest.map((d) => d.seq), [2, 3]);

      const all = await col.find({}).sort({ seq: 1 }).toArray();
      assert.deepEqual(all.map((d) => d.seq), [1, 2, 3]);
    } finally {
      await cleanup();
    }
  });

  it('raw: true and explain do not collide with normal findOne/find', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('raw_explain');
      await col.insertOne({ k: 'item1', val: 42 });

      const rawDoc = await col.findOne({ k: 'item1' }, { raw: true });
      assert.ok(Buffer.isBuffer(rawDoc));

      const normalDoc = await col.findOne({ k: 'item1' });
      assert.ok(!Buffer.isBuffer(normalDoc));
      assert.equal(normalDoc.val, 42);

      const explained = await col.find({ k: 'item1' }, { explain: 'queryPlanner' }).toArray();
      assert.ok(explained.length >= 1);
      assert.ok(explained[0].queryPlanner || explained[0].stages);

      const docs = await col.find({ k: 'item1' }).toArray();
      assert.equal(docs.length, 1);
      assert.equal(docs[0].val, 42);
    } finally {
      await cleanup();
    }
  });

  it('chained AggregationCursor .match() and .out() do not poison or skip eviction', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const src = db.collection('agg_chain_src');
      const dst = db.collection('agg_chain_dst');
      await src.insertMany([{ kind: 'a', v: 1 }, { kind: 'b', v: 2 }]);
      await dst.insertOne({ kind: 'old', v: 99 });

      // Warm dst cache
      assert.equal((await dst.find({}).toArray()).length, 1);

      const onlyA = await src.aggregate([]).match({ kind: 'a' }).toArray();
      assert.equal(onlyA.length, 1);
      assert.equal(onlyA[0].kind, 'a');

      const allSrc = await src.aggregate([]).toArray();
      assert.equal(allSrc.length, 2);

      // Chained .out() must evict dst
      await src.aggregate([{ $match: { kind: 'b' } }]).out('agg_chain_dst').toArray();
      const dstAfter = await dst.find({}).toArray();
      assert.equal(dstAfter.length, 1);
      assert.equal(dstAfter[0].kind, 'b');
    } finally {
      await cleanup();
    }
  });
});

describe('regression - invalidation completeness', () => {
  it('$lookup aggregation is evicted when the joined collection is updated', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const orders = db.collection('lookup_orders');
      const users = db.collection('lookup_users');

      await users.insertOne({ _id: 'u1', name: 'OldName' });
      await orders.insertOne({ _id: 'o1', userId: 'u1' });

      const pipeline = [
        {
          $lookup: {
            from: 'lookup_users',
            localField: 'userId',
            foreignField: '_id',
            as: 'user',
          },
        },
      ];

      const before = await orders.aggregate(pipeline).toArray();
      assert.equal(before[0].user[0].name, 'OldName');

      await users.updateOne({ _id: 'u1' }, { $set: { name: 'NewName' } });

      const after = await orders.aggregate(pipeline).toArray();
      assert.equal(after[0].user[0].name, 'NewName');
    } finally {
      await cleanup();
    }
  });

  it('initializeOrderedBulkOp and db.command evict affected collection cache', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('bulk_cmd_test');
      await col.insertOne({ _id: 1, v: 'v1' });
      assert.equal((await col.findOne({ _id: 1 })).v, 'v1');

      const bulk = col.initializeOrderedBulkOp();
      bulk.find({ _id: 1 }).updateOne({ $set: { v: 'v2' } });
      await bulk.execute();
      assert.equal((await col.findOne({ _id: 1 })).v, 'v2');

      await db.command({
        update: 'bulk_cmd_test',
        updates: [{ q: { _id: 1 }, u: { $set: { v: 'v3' } } }],
      });
      assert.equal((await col.findOne({ _id: 1 })).v, 'v3');
    } finally {
      await cleanup();
    }
  });

  it('distinct(key, { cache: false }) filters on the document field cache: false', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('distinct_cache_field');
      await col.insertMany([
        { tag: 'yes', cache: false },
        { tag: 'no', cache: true },
      ]);

      const res = await col.distinct('tag', { cache: false });
      assert.deepEqual(res, ['yes']);
    } finally {
      await cleanup();
    }
  });

  it('col.rename returns a CachedCollection and evicts both names', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const oldCol = db.collection('rename_src_c');
      await oldCol.insertOne({ x: 1 });
      assert.equal((await oldCol.findOne({ x: 1 })).x, 1);

      const newCol = await oldCol.rename('rename_dst_c', { dropTarget: true });
      assert.ok(newCol instanceof cached.Collection);
      assert.equal(await oldCol.findOne({ x: 1 }), null);
      assert.equal((await newCol.findOne({ x: 1 })).x, 1);

      await newCol.updateOne({ x: 1 }, { $set: { x: 2 } });
      assert.equal((await newCol.findOne({ x: 1 })), null);
      assert.equal((await newCol.findOne({ x: 2 })).x, 2);
    } finally {
      await cleanup();
    }
  });

  it('client.cacheStats works before db() and counts stampede misses accurately', async () => {
    const { client, db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const initialStats = client.cacheStats();
      assert.equal(initialStats.hits, 0);
      assert.equal(initialStats.misses, 0);

      const col = db.collection('stats_stampede');
      await col.insertOne({ k: 1 });

      await Promise.all(Array.from({ length: 10 }, () => col.findOne({ k: 1 })));
      const s = client.cacheStats();
      assert.equal(s.misses, 1);
      assert.equal(s.inflightDeduplications, 9);
    } finally {
      await cleanup();
    }
  });
});

describe('regression - compression, disk/hybrid modes, and fast path', () => {
  it('end-to-end MongoDB works with lz4, zstd, disk, hybrid, and metrics:false fast path', async () => {
    const configs = [
      { compression: 'lz4', compressMinBytes: 64, metrics: false },
      { compression: 'zstd', compressMinBytes: 64 },
      { storage: 'disk', maxMemoryMb: 0, maxDiskMb: 32, compression: 'lz4' },
      { storage: 'hybrid', maxMemoryMb: 1, maxDiskMb: 32, compression: 'zstd' },
    ];

    for (const cfg of configs) {
      const { client, db, cleanup } = await createCachedClient(cfg);
      try {
        const col = db.collection('mode_test');
        const big = 'payload-'.repeat(40);
        await col.insertOne({ _id: 'm1', big, n: 1 });

        // 1-arg findOne fast path (miss then hit)
        const r1 = await col.findOne({ _id: 'm1' });
        const r2 = await col.findOne({ _id: 'm1' });
        assert.equal(r1.big, big);
        assert.equal(r2.big, big);

        // Write invalidates across RAM/Disk/Hybrid
        await col.updateOne({ _id: 'm1' }, { $set: { n: 2 } });
        const r3 = await col.findOne({ _id: 'm1' });
        assert.equal(r3.n, 2);

        if (cfg.metrics === false) {
          assert.deepEqual(client.cacheStats(), { enabled: false });
        } else {
          assert.ok(client.cacheStats().hits >= 1);
        }
      } finally {
        await cleanup();
      }
    }
  });
});

describe('regression - two-tier _id invalidation and write-through', () => {
  it('single-_id updates keep unrelated _ids warm while evicting target _id and range queries', async () => {
    const { client, db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('two_tier_pts');
      await col.insertMany([
        { _id: 'p1', name: 'One', tag: 'a' },
        { _id: 'p2', name: 'Two', tag: 'a' },
      ]);

      // Warm point lookups, projection, Tier-2 find, and non-_id findOne
      assert.equal((await col.findOne({ _id: 'p1' })).name, 'One');
      assert.equal((await col.findOne({ _id: 'p1' }, { projection: { name: 1 } })).name, 'One');
      assert.equal((await col.findOne({ _id: 'p2' })).name, 'Two');
      assert.equal((await col.find({ tag: 'a' }).toArray()).length, 2);
      assert.equal(await col.countDocuments({ tag: 'a' }), 2);

      // Update p1 ONLY
      await col.updateOne({ _id: 'p1' }, { $set: { name: 'OneUpdated', tag: 'b' } });

      const hitsBeforeP2 = client.cacheStats().hits;
      // p2 MUST still be a cache hit!
      assert.equal((await col.findOne({ _id: 'p2' })).name, 'Two');
      assert.equal(client.cacheStats().hits, hitsBeforeP2 + 1, 'unrelated _id p2 must remain cached');

      // p1 (full & projected) and Tier-2 queries MUST reflect the write
      assert.equal((await col.findOne({ _id: 'p1' })).name, 'OneUpdated');
      assert.equal((await col.findOne({ _id: 'p1' }, { projection: { name: 1 } })).name, 'OneUpdated');
      assert.equal((await col.find({ tag: 'a' }).toArray()).length, 1);
      assert.equal(await col.countDocuments({ tag: 'a' }), 1);

      // Non-_id write evicts p2 as well
      await col.updateMany({ tag: 'b' }, { $set: { tag: 'c' } });
      const hitsBeforeNonId = client.cacheStats().hits;
      assert.equal((await col.findOne({ _id: 'p2' })).name, 'Two');
      assert.equal(client.cacheStats().hits, hitsBeforeNonId, 'updateMany must evict all _id entries');
    } finally {
      await cleanup();
    }
  });

  it('insertOne invalidates negative point cache and preserves BSON undefined-field parity', async () => {
    const { client, db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('two_tier_insert');
      await col.insertOne({ _id: 'keep', v: 10 });
      assert.equal((await col.findOne({ _id: 'keep' })).v, 10);
      assert.equal(await col.findOne({ _id: 'newdoc' }), null); // negative cache hit

      await col.insertOne({ _id: 'newdoc', v: 20, undefField: undefined });

      const hits0 = client.cacheStats().hits;
      assert.equal((await col.findOne({ _id: 'keep' })).v, 10);
      assert.equal(client.cacheStats().hits, hits0 + 1, 'existing _id keep stays warm across insertOne');

      const inserted = await col.findOne({ _id: 'newdoc' });
      const insertedUncached = await col.findOne({ _id: 'newdoc' }, { cache: false });
      assert.deepEqual(inserted, insertedUncached, 'must match uncached MongoDB BSON parity (undefined -> null)');
    } finally {
      await cleanup();
    }
  });

  it('findOneAndUpdate and findOneAndReplace with returnDocument: after write-through into cache', async () => {
    const { client, db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('two_tier_wt');
      await col.insertOne({ _id: 'w1', count: 1, label: 'init' });

      const updated = await col.findOneAndUpdate(
        { _id: 'w1' },
        { $set: { count: 2, label: 'updated' } },
        { returnDocument: 'after' }
      );
      assert.equal(updated.count, 2);

      // Next findOne({ _id: 'w1' }) should be an immediate cache hit!
      const hits0 = client.cacheStats().hits;
      const cachedDoc = await col.findOne({ _id: 'w1' });
      assert.equal(cachedDoc.count, 2);
      assert.equal(cachedDoc.label, 'updated');
      assert.equal(client.cacheStats().hits, hits0 + 1, 'findOneAndUpdate(after) must write-through to Tier-1');

      const replaced = await col.findOneAndReplace(
        { _id: 'w1' },
        { _id: 'w1', count: 99, label: 'replaced' },
        { returnDocument: 'after' }
      );
      assert.equal(replaced.count, 99);

      const hits1 = client.cacheStats().hits;
      const cachedReplaced = await col.findOne({ _id: 'w1' });
      assert.equal(cachedReplaced.label, 'replaced');
      assert.equal(client.cacheStats().hits, hits1 + 1, 'findOneAndReplace(after) must write-through');
    } finally {
      await cleanup();
    }
  });
});
