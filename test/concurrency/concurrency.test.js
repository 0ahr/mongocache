'use strict';

/**
 * test/concurrency/concurrency.test.js
 *
 * Concurrency tests:
 *   - 100 concurrent misses produce one DB query (stampede protection)
 *   - failed in-flight propagates to all waiters without poisoning the cache
 *   - concurrent reads and writes never leave stale entries
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo, stopMongo, createCachedClient } = require('../helpers/mongo');
const { InFlight } = require('../../src/engine/inflight');

before(async () => { await startMongo(); });
after(async () => { await stopMongo(); });

describe('concurrency - stampede protection (unit)', () => {
  it('100 concurrent dedupe calls on the same key invoke queryFn once', async () => {
    const inflight = new InFlight();
    let dbCalls = 0;

    const queryFn = async () => {
      dbCalls++;
      await new Promise(r => setTimeout(r, 20));
      return { data: 42 };
    };

    const promises = Array.from({ length: 100 }, () =>
      inflight.dedupe('hotkey', queryFn, null)
    );
    const results = await Promise.all(promises);

    assert.equal(dbCalls, 1, 'DB should be called exactly once');
    for (const r of results) {
      assert.deepEqual(r, { data: 42 });
    }
  });

  it('error in inflight propagates to all waiters', async () => {
    const inflight = new InFlight();
    let dbCalls = 0;

    const failFn = async () => {
      dbCalls++;
      await new Promise(r => setTimeout(r, 10));
      throw new Error('connection refused');
    };

    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () => inflight.dedupe('errkey', failFn, null))
    );

    assert.equal(dbCalls, 1, 'DB should be called exactly once even on error');
    for (const r of results) {
      assert.equal(r.status, 'rejected');
      assert.match(r.reason.message, /connection refused/);
    }

    // Cache should not be poisoned – next call should retry
    let retryCalled = false;
    const result = await inflight.dedupe('errkey', async () => {
      retryCalled = true;
      return 'recovered';
    }, null);
    assert.equal(retryCalled, true, 'next request should retry after error');
    assert.equal(result, 'recovered');
  });
});

describe('concurrency - integration reads/writes', () => {
  it('concurrent findOne calls on the same key return consistent results', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('conc_users');
      await col.insertOne({ name: 'Frank', score: 100 });

      // Fire 20 concurrent reads
      const results = await Promise.all(
        Array.from({ length: 20 }, () => col.findOne({ name: 'Frank' }))
      );

      for (const r of results) {
        assert.ok(r, 'result should not be null');
        assert.equal(r.name, 'Frank');
        assert.equal(r.score, 100);
      }
    } finally {
      await cleanup();
    }
  });

  it('write followed by read returns fresh data under concurrency', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('conc_items');
      await col.insertOne({ item: 'gadget', stock: 10 });

      // Warm cache
      await col.findOne({ item: 'gadget' });

      // Concurrent write + reads
      await Promise.all([
        col.updateOne({ item: 'gadget' }, { $set: { stock: 5 } }),
        col.findOne({ item: 'gadget' }),
        col.findOne({ item: 'gadget' }),
      ]);

      // After all concurrent ops, the final read must be correct
      const final = await col.findOne({ item: 'gadget' });
      assert.equal(final.stock, 5, 'final read must reflect the write');
    } finally {
      await cleanup();
    }
  });

  it('concurrent stampede callers receive independent cloned objects', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('conc_clone');
      await col.insertOne({ key: 'shared', nested: { count: 1 } });

      // Clear cache and fire two concurrent reads (stampede)
      const [r1, r2] = await Promise.all([
        col.findOne({ key: 'shared' }),
        col.findOne({ key: 'shared' }),
      ]);

      // Mutate r1; r2 and subsequent cached reads must NOT see the mutation
      r1.nested.count = 999;
      assert.equal(r2.nested.count, 1, 'waiter must receive an independent clone');

      const r3 = await col.findOne({ key: 'shared' });
      assert.equal(r3.nested.count, 1, 'cache must not be mutated');
    } finally {
      await cleanup();
    }
  });

  it('post-write reader does not join stale pre-write in-flight query', async () => {
    const { executeCachedRead } = require('../../src/reader');
    const { Store } = require('../../src/engine/store');
    const { InFlight } = require('../../src/engine/inflight');
    const { Generations } = require('../../src/engine/generations');
    const { evictOnWrite } = require('../../src/invalidation/write');

    const store = new Store({ maxEntries: 100, maxMemoryBytes: 1024 * 1024 });
    const inflight = new InFlight();
    const generations = new Generations();
    const engine = {
      store,
      inflight,
      generations,
      config: { enabled: true, defaultTtlMs: 60_000, clone: true },
      metrics: null,
    };

    let releaseOldRead;
    const oldReadGate = new Promise(r => { releaseOldRead = r; });
    let dbValue = 'old';

    const makeRead = () => executeCachedRead({
      engine,
      collKey: 'db.items',
      collName: 'items',
      keyParams: { db: 'db', collection: 'items', op: 'findOne', filter: { id: 1 } },
      driverCall: async () => {
        if (dbValue === 'old') {
          await oldReadGate;
          return { id: 1, v: 'old' };
        }
        return { id: 1, v: 'new' };
      },
    });

    // 1. Start slow read at gen 0
    const pOld = makeRead();
    await new Promise(r => setTimeout(r, 5));

    // 2. Write happens -> DB now has 'new', cache evicted, gen becomes 1
    dbValue = 'new';
    evictOnWrite(store, generations, 'db.items');

    // 3. New read arrives at gen 1 -> MUST NOT join pOld!
    const resNew = await makeRead();
    assert.equal(resNew.v, 'new');

    // 4. Release old read -> must NOT overwrite cache with 'old'
    releaseOldRead();
    const resOld = await pOld;
    assert.equal(resOld.v, 'old');

    // 5. Subsequent cache read MUST still return 'new'
    const resAfter = await makeRead();
    assert.equal(resAfter.v, 'new', 'cache must not be poisoned by pre-write in-flight query');
  });
});
