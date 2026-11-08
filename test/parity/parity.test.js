'use strict';

/**
 * test/parity/parity.test.js
 *
 * Parity tests: run the same operations against the plain driver and against
 * mongocache, and assert identical results.
 *
 * If these pass, the drop-in promise holds.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo, stopMongo, createCachedClient, createDriverClient } = require('../helpers/mongo');

before(async () => { await startMongo(); });
after(async () => { await stopMongo(); });

describe('parity - findOne', () => {
  it('returns null when no document matches', async () => {
    const { db: cDb, cleanup: c1 } = await createCachedClient();
    const { db: dDb, cleanup: c2 } = await createDriverClient();
    try {
      const r1 = await cDb.collection('users').findOne({ _id: 'nonexistent' });
      const r2 = await dDb.collection('users').findOne({ _id: 'nonexistent' });
      assert.equal(r1, r2);
    } finally {
      await c1(); await c2();
    }
  });

  it('returns matching document', async () => {
    const { db: cDb, cleanup: c1 } = await createCachedClient();
    const { db: dDb, cleanup: c2 } = await createDriverClient();
    try {
      const doc = { name: 'Alice', age: 30 };
      await cDb.collection('users').insertOne({ ...doc });
      await dDb.collection('users').insertOne({ ...doc });

      const r1 = await cDb.collection('users').findOne({ name: 'Alice' });
      const r2 = await dDb.collection('users').findOne({ name: 'Alice' });
      assert.equal(r1.name, r2.name);
      assert.equal(r1.age, r2.age);
    } finally {
      await c1(); await c2();
    }
  });
});

describe('parity - find + toArray', () => {
  it('returns empty array when collection is empty', async () => {
    const { db, cleanup } = await createCachedClient();
    try {
      const docs = await db.collection('items').find({}).toArray();
      assert.deepEqual(docs, []);
    } finally { await cleanup(); }
  });

  it('returns all matching documents', async () => {
    const { db: cDb, cleanup: c1 } = await createCachedClient();
    const { db: dDb, cleanup: c2 } = await createDriverClient();
    try {
      const docs = [{ x: 1 }, { x: 2 }, { x: 3 }];
      await cDb.collection('items').insertMany(docs.map(d => ({ ...d })));
      await dDb.collection('items').insertMany(docs.map(d => ({ ...d })));

      const r1 = await cDb.collection('items').find({}).toArray();
      const r2 = await dDb.collection('items').find({}).toArray();
      assert.equal(r1.length, r2.length);
      const vals1 = r1.map(d => d.x).sort((a,b) => a-b);
      const vals2 = r2.map(d => d.x).sort((a,b) => a-b);
      assert.deepEqual(vals1, vals2);
    } finally {
      await c1(); await c2();
    }
  });
});

describe('parity - countDocuments', () => {
  it('returns 0 for empty collection', async () => {
    const { db, cleanup } = await createCachedClient();
    try {
      const count = await db.collection('things').countDocuments();
      assert.equal(count, 0);
    } finally { await cleanup(); }
  });

  it('returns correct count after insert', async () => {
    const { db: cDb, cleanup: c1 } = await createCachedClient();
    const { db: dDb, cleanup: c2 } = await createDriverClient();
    try {
      await cDb.collection('things').insertMany([{ n: 1 }, { n: 2 }, { n: 3 }]);
      await dDb.collection('things').insertMany([{ n: 1 }, { n: 2 }, { n: 3 }]);
      const r1 = await cDb.collection('things').countDocuments({});
      const r2 = await dDb.collection('things').countDocuments({});
      assert.equal(r1, r2);
    } finally {
      await c1(); await c2();
    }
  });
});

describe('parity - distinct', () => {
  it('returns distinct values', async () => {
    const { db: cDb, cleanup: c1 } = await createCachedClient();
    const { db: dDb, cleanup: c2 } = await createDriverClient();
    try {
      const rows = [{ color: 'red' }, { color: 'blue' }, { color: 'red' }];
      await cDb.collection('fruits').insertMany(rows.map(r => ({ ...r })));
      await dDb.collection('fruits').insertMany(rows.map(r => ({ ...r })));
      const r1 = (await cDb.collection('fruits').distinct('color')).sort();
      const r2 = (await dDb.collection('fruits').distinct('color')).sort();
      assert.deepEqual(r1, r2);
    } finally {
      await c1(); await c2();
    }
  });

  it('distinct with query filter differentiates cache keys', async () => {
    const { db, cleanup } = await createCachedClient();
    try {
      const col = db.collection('distinct_filtered');
      await col.insertMany([
        { color: 'red', inStock: true },
        { color: 'blue', inStock: false },
        { color: 'green', inStock: true },
      ]);

      const inStock = await col.distinct('color', { inStock: true });
      const outOfStock = await col.distinct('color', { inStock: false });

      assert.deepEqual(inStock.sort(), ['green', 'red']);
      assert.deepEqual(outOfStock.sort(), ['blue']);
    } finally {
      await cleanup();
    }
  });
});

describe('parity - insertOne / updateOne / deleteOne', () => {
  it('insertOne returns insertedId', async () => {
    const { db, cleanup } = await createCachedClient();
    try {
      const result = await db.collection('logs').insertOne({ msg: 'hello' });
      assert.ok(result.insertedId);
    } finally { await cleanup(); }
  });

  it('updateOne returns matchedCount / modifiedCount', async () => {
    const { db, cleanup } = await createCachedClient();
    try {
      await db.collection('users').insertOne({ name: 'Bob', score: 10 });
      const result = await db.collection('users').updateOne(
        { name: 'Bob' },
        { $set: { score: 20 } }
      );
      assert.equal(result.matchedCount, 1);
      assert.equal(result.modifiedCount, 1);
    } finally { await cleanup(); }
  });

  it('deleteOne returns deletedCount', async () => {
    const { db, cleanup } = await createCachedClient();
    try {
      await db.collection('users').insertOne({ name: 'Carol' });
      const result = await db.collection('users').deleteOne({ name: 'Carol' });
      assert.equal(result.deletedCount, 1);
    } finally { await cleanup(); }
  });

  it('preserves fields named cache and clone on inserted documents', async () => {
    const { db, cleanup } = await createCachedClient();
    try {
      const doc = { name: 'ConfigDoc', cache: true, clone: false };
      await db.collection('configs').insertOne(doc);
      const found = await db.collection('configs').findOne({ name: 'ConfigDoc' });
      assert.equal(found.cache, true, 'cache field must not be stripped');
      assert.equal(found.clone, false, 'clone field must not be stripped');
    } finally { await cleanup(); }
  });
});

describe('parity - aggregate', () => {
  it('returns matching aggregation results', async () => {
    const { db: cDb, cleanup: c1 } = await createCachedClient();
    const { db: dDb, cleanup: c2 } = await createDriverClient();
    try {
      const docs = [
        { category: 'A', amount: 10 },
        { category: 'A', amount: 20 },
        { category: 'B', amount: 15 },
      ];
      await cDb.collection('sales').insertMany(docs.map(d => ({ ...d })));
      await dDb.collection('sales').insertMany(docs.map(d => ({ ...d })));

      const pipeline = [
        { $group: { _id: '$category', total: { $sum: '$amount' } } },
        { $sort: { _id: 1 } },
      ];

      const r1 = await cDb.collection('sales').aggregate(pipeline).toArray();
      const r2 = await dDb.collection('sales').aggregate(pipeline).toArray();
      assert.deepEqual(r1, r2);
    } finally {
      await c1(); await c2();
    }
  });

  it('aggregate with $out writes to target collection and evicts cache', async () => {
    const { db, client, cleanup } = await createCachedClient();
    try {
      const source = db.collection('agg_source');
      const target = db.collection('agg_target');

      await source.insertMany([{ v: 1 }, { v: 2 }]);
      await target.insertOne({ v: 999 });

      // Warm target collection cache
      const cachedBefore = await target.find({}).toArray();
      assert.equal(cachedBefore.length, 1);

      // Run aggregate with $out
      await source.aggregate([
        { $match: { v: { $gt: 0 } } },
        { $out: 'agg_target' },
      ]).toArray();

      // Target collection cache should have been evicted and now has 2 documents
      const freshAfter = await target.find({}).toArray();
      assert.equal(freshAfter.length, 2);
    } finally {
      await cleanup();
    }
  });
});

describe('parity - cursor chaining', () => {
  it('sort, limit, skip, project, batchSize chained modifiers return expected results', async () => {
    const { db: cDb, cleanup: c1 } = await createCachedClient();
    const { db: dDb, cleanup: c2 } = await createDriverClient();
    try {
      const docs = [
        { id: 1, val: 10, secret: 'x' },
        { id: 2, val: 20, secret: 'y' },
        { id: 3, val: 30, secret: 'z' },
        { id: 4, val: 40, secret: 'w' },
      ];
      await cDb.collection('chain').insertMany(docs.map(d => ({ ...d })));
      await dDb.collection('chain').insertMany(docs.map(d => ({ ...d })));

      const r1 = await cDb.collection('chain')
        .find({})
        .sort({ val: -1 })
        .skip(1)
        .limit(2)
        .project({ secret: 0, _id: 0 })
        .batchSize(1)
        .toArray();

      const r2 = await dDb.collection('chain')
        .find({})
        .sort({ val: -1 })
        .skip(1)
        .limit(2)
        .project({ secret: 0, _id: 0 })
        .batchSize(1)
        .toArray();

      assert.deepEqual(r1, r2);
    } finally {
      await c1(); await c2();
    }
  });
});

describe('parity - estimatedDocumentCount', () => {
  it('returns count of collection', async () => {
    const { db, cleanup } = await createCachedClient();
    try {
      await db.collection('est_count').insertMany([{ a: 1 }, { a: 2 }]);
      const count = await db.collection('est_count').estimatedDocumentCount();
      assert.equal(count, 2);
    } finally {
      await cleanup();
    }
  });
});

describe('parity - static MongoClient.connect', () => {
  it('connects via static method', async () => {
    const { getUri } = require('../helpers/mongo');
    const { MongoClient } = require('../../src/index');
    const uri = getUri();
    const client = await MongoClient.connect(uri);
    try {
      assert.ok(client);
      const db = client.db('static_test');
      await db.collection('items').insertOne({ test: 1 });
      const found = await db.collection('items').findOne({ test: 1 });
      assert.equal(found.test, 1);
    } finally {
      await client.close();
    }
  });
});
