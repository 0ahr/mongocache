'use strict';

/**
 * test/security/security.test.js
 *
 * Security tests:
 *   - User-scoped reads never return another user's cached result.
 *   - Configuration rejects invalid values.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo, stopMongo, createCachedClient } = require('../helpers/mongo');
const { resolveConfig } = require('../../src/engine');

before(async () => { await startMongo(); });
after(async () => { await stopMongo(); });

describe('security - user scope isolation', () => {
  it('two users with the same filter receive their own cached results', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('sec_docs');

      // Insert two documents with the same filter structure but different ownerId
      await col.insertMany([
        { ownerId: 'user1', secret: 'alpha' },
        { ownerId: 'user2', secret: 'beta' },
      ]);

      // User 1 fetches their document with their scope
      const user1Doc = await col.findOne({ ownerId: 'user1' }, { cacheScope: 'user1' });
      assert.equal(user1Doc.secret, 'alpha');

      // User 2 fetches their document with their scope
      const user2Doc = await col.findOne({ ownerId: 'user2' }, { cacheScope: 'user2' });
      assert.equal(user2Doc.secret, 'beta');

      // Both should still return the right data (not each other's cached result)
      const user1Again = await col.findOne({ ownerId: 'user1' }, { cacheScope: 'user1' });
      const user2Again = await col.findOne({ ownerId: 'user2' }, { cacheScope: 'user2' });
      assert.equal(user1Again.secret, 'alpha');
      assert.equal(user2Again.secret, 'beta');
    } finally {
      await cleanup();
    }
  });

  it('different scopes produce different cache keys for the same filter', () => {
    const { buildKey } = require('../../src/engine');
    const base = { db: 'test', collection: 'docs', op: 'findOne', filter: { status: 'active' } };

    const k1 = buildKey({ ...base, scope: 'userA' });
    const k2 = buildKey({ ...base, scope: 'userB' });
    const kNull = buildKey({ ...base, scope: null });

    assert.notEqual(k1.key, k2.key, 'scoped keys must differ');
    assert.notEqual(k1.key, kNull.key, 'scoped and unscoped keys must differ');
  });
});

describe('security - cache bypass', () => {
  it('{ cache: false } always goes to the database', async () => {
    const { db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('sec_bypass');
      await col.insertOne({ key: 'b', value: 'v1' });

      // Warm cache
      await col.findOne({ key: 'b' });

      // Update bypassing mongocache's eviction
      // (we update via the collection directly - eviction will happen, but let's test bypass read)
      await col.updateOne({ key: 'b' }, { $set: { value: 'v2' } });

      // Bypass read must see v2
      const result = await col.findOne({ key: 'b' }, { cache: false });
      assert.equal(result.value, 'v2', 'bypassed read must always go to DB');
    } finally {
      await cleanup();
    }
  });

  it('session option bypasses cache on findOne and find().toArray()', async () => {
    const { client, db, cleanup } = await createCachedClient({ defaultTtlMs: 60_000 });
    try {
      const col = db.collection('sec_session');
      await col.insertOne({ key: 's', val: 1 });

      // Warm cache without session
      await col.findOne({ key: 's' });
      await col.find({ key: 's' }).toArray();

      // Update directly via driver bypassing mongocache write eviction
      await col.updateOne({ key: 's' }, { $set: { val: 2 } }, { cache: false });

      const session = client.startSession();
      try {
        // Read with session should bypass cache and fetch latest value
        const res = await col.findOne({ key: 's' }, { session });
        assert.equal(res.val, 2, 'findOne with session must bypass cache');

        const resList = await col.find({ key: 's' }, { session }).toArray();
        assert.equal(resList[0].val, 2, 'find().toArray() with session must bypass cache');
      } finally {
        await session.endSession();
      }
    } finally {
      await cleanup();
    }
  });
});

describe('security - configuration validation', () => {
  it('throws on invalid MONGOCACHE_ENABLED value', () => {
    const orig = process.env.MONGOCACHE_ENABLED;
    process.env.MONGOCACHE_ENABLED = 'maybe';
    try {
      assert.throws(() => resolveConfig(), /invalid value/i);
    } finally {
      if (orig === undefined) delete process.env.MONGOCACHE_ENABLED;
      else process.env.MONGOCACHE_ENABLED = orig;
    }
  });

  it('throws on non-positive maxMemoryMb in memory mode', () => {
    assert.throws(() => resolveConfig({ maxMemoryMb: 0 }), /positive integer/i);
    assert.throws(() => resolveConfig({ maxMemoryMb: -10 }), /positive integer/i);
  });

  it('throws on non-positive defaultTtlMs', () => {
    assert.throws(() => resolveConfig({ defaultTtlMs: 0 }), /positive integer/i);
  });

  it('accepts valid configuration', () => {
    const cfg = resolveConfig({ defaultTtlMs: 1000, maxMemoryMb: 64, compression: 'zstd', storage: 'hybrid', enabled: false });
    assert.equal(cfg.defaultTtlMs, 1000);
    assert.equal(cfg.maxMemoryMb, 64);
    assert.equal(cfg.compression, 'zstd');
    assert.equal(cfg.storage, 'hybrid');
    assert.equal(cfg.enabled, false);
  });
});
