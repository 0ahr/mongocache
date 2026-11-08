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
});
