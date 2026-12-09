'use strict';

/**
 * test/unit/native-edge-cases.test.js
 *
 * Verifies every critical edge case patched by the C++20 native engine:
 *   - __proto__ and constructor own fields, null-prototype objects
 *   - Buffer vs Uint8Array isolation
 *   - Binary position slicing, ObjectId/Decimal128 buffer isolation
 *   - Map, Set, RegExp, BigInt, Date, circular reference safety
 *   - Oversize entry guard (never wipes existing entries)
 *   - Invalid ttlMs rejection
 *   - Generations dropDatabase / clearCache monotonic bump when gen === 0
 *   - InFlight clear() race isolation
 *   - Keys canonicalization for Map, Set, Uint8Array, functions, undefined, explain, raw, readConcern
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId, Long, Decimal128, Binary, Timestamp, UUID, Int32 } = require('mongodb');
const {
  Store,
  Generations,
  InFlight,
  deepClone,
  buildKey,
  createNativeEngine,
  MISS_SENTINEL,
} = require('../../src/engine');

describe('native C++20 engine - edge cases', () => {
  it('preserves own __proto__, constructor fields, and null-prototype objects without prototype pollution', () => {
    const store = new Store({ maxMemoryBytes: 1024 * 1024 });
    const rawDoc = JSON.parse('{"__proto__": {"polluted": true}, "constructor": "safe", "x": 1}');
    const nullProto = Object.assign(Object.create(null), { a: 10 });

    store.set('k1', { rawDoc, nullProto }, { ttlMs: 60_000, collection: 'db.col' });
    const hit = store.get('k1', true);
    assert.ok(hit);
    assert.equal(Object.prototype.hasOwnProperty.call(hit.value.rawDoc, '__proto__'), true);
    assert.deepEqual(hit.value.rawDoc['__proto__'], { polluted: true });
    assert.equal(({}).polluted, undefined);
    assert.equal(hit.value.rawDoc.constructor, 'safe');
    assert.equal(Object.getPrototypeOf(hit.value.nullProto), null);
    assert.equal(hit.value.nullProto.a, 10);

    // Mutating returned clone must not corrupt store
    hit.value.rawDoc.constructor = 'mutated';
    const hit2 = store.get('k1', true);
    assert.equal(hit2.value.rawDoc.constructor, 'safe');
  });

  it('distinguishes Buffer vs Uint8Array and isolates BSON buffers', () => {
    const oid = new ObjectId();
    const dec = Decimal128.fromString('99.95');
    const uuid = new UUID();
    const bin = new Binary(Buffer.from('hello world'), 0);
    // Simulate larger backing buffer than position
    const bigBacking = Buffer.alloc(16);
    Buffer.from('abc').copy(bigBacking);
    const partialBin = new Binary(bigBacking, 0);
    partialBin.position = 3;

    const u8 = new Uint8Array([1, 2, 3]);
    const buf = Buffer.from([4, 5, 6]);
    const payload = { oid, dec, uuid, bin, partialBin, u8, buf };

    const store = new Store({ maxMemoryBytes: 1024 * 1024 });
    store.set('bson', payload, { ttlMs: 60_000, collection: 'db.col' });
    const hit = store.get('bson', true).value;

    assert.equal(Buffer.isBuffer(hit.buf), true);
    assert.equal(Buffer.isBuffer(hit.u8), false);
    assert.equal(hit.u8 instanceof Uint8Array, true);
    assert.deepEqual(Array.from(hit.u8), [1, 2, 3]);

    assert.ok(hit.oid instanceof ObjectId);
    assert.ok(hit.oid.equals(oid));
    hit.oid.id[0] ^= 0xff;
    assert.ok(store.get('bson', true).value.oid.equals(oid), 'ObjectId bytes must be isolated');

    assert.ok(hit.dec instanceof Decimal128);
    assert.equal(hit.dec.toString(), '99.95');

    assert.ok(hit.uuid instanceof UUID);
    assert.ok(hit.uuid.equals(uuid));

    assert.ok(hit.partialBin instanceof Binary);
    assert.equal(hit.partialBin.position, 3);
    assert.equal(Buffer.from(hit.partialBin.buffer).toString(), 'abc');
  });

  it('clones Map, Set, RegExp, BigInt, Date and skips circular objects safely without crashing', () => {
    const store = new Store({ maxMemoryBytes: 1024 * 1024 });
    const val = {
      m: new Map([['a', 1], ['b', 2]]),
      s: new Set(['x', 'y']),
      re: /abc\d+/gi,
      bi: 90071992547409931234n,
      dt: new Date('2025-05-05T00:00:00Z'),
    };
    assert.equal(store.set('complex', val, { ttlMs: 60_000, collection: 'db.col' }), true);
    const out = store.get('complex', true).value;
    assert.ok(out.m instanceof Map);
    assert.equal(out.m.get('b'), 2);
    assert.ok(out.s instanceof Set);
    assert.equal(out.s.has('y'), true);
    assert.ok(out.re instanceof RegExp);
    assert.equal(out.re.source, 'abc\\d+');
    assert.equal(out.re.flags, 'gi');
    assert.equal(out.bi, 90071992547409931234n);
    assert.equal(out.dt.getTime(), val.dt.getTime());

    // Circular object must not crash store or deepClone
    const circ = { a: 1 };
    circ.self = circ;
    assert.equal(store.set('circ', circ, { ttlMs: 60_000, collection: 'db.col' }), false);
    assert.equal(deepClone(circ), circ);
  });

  it('rejects oversized entries without wiping valid cached entries', () => {
    const store = new Store({ maxMemoryBytes: 2048 });
    assert.equal(store.set('small1', { v: 1 }, { ttlMs: 60_000, collection: 'db.col' }), true);
    assert.equal(store.set('small2', { v: 2 }, { ttlMs: 60_000, collection: 'db.col' }), true);

    const huge = { big: 'x'.repeat(10_000) };
    assert.equal(store.set('huge', huge, { ttlMs: 60_000, collection: 'db.col' }), false);

    assert.equal(store.get('small1').value.v, 1);
    assert.equal(store.get('small2').value.v, 2);
    assert.equal(store.get('huge'), undefined);
  });

  it('rejects invalid ttlMs values cleanly', () => {
    const store = new Store({ maxMemoryBytes: 1024 * 1024 });
    assert.equal(store.set('a', 1, { ttlMs: 0, collection: 'db.col' }), false);
    assert.equal(store.set('b', 1, { ttlMs: -5, collection: 'db.col' }), false);
    assert.equal(store.set('c', 1, { ttlMs: NaN, collection: 'db.col' }), false);
    assert.equal(store.set('d', 1, { ttlMs: '5000', collection: 'db.col' }), false);
  });

  it('Generations handles dropDatabase and clearCache even when collection gen is 0', () => {
    const native = createNativeEngine(100, 1024 * 1024);
    const gens = new Generations(native);

    const beforeDrop = gens.get('mydb.never_written');
    assert.equal(beforeDrop, 0);

    gens.incrementDatabase('mydb');
    assert.notEqual(gens.get('mydb.never_written'), beforeDrop);

    const beforeClear = gens.get('otherdb.fresh');
    gens.incrementGlobal();
    assert.notEqual(gens.get('otherdb.fresh'), beforeClear);
  });

  it('InFlight clear() does not let stale promise delete a newer entry', async () => {
    const inflight = new InFlight();
    let releaseOld;
    const oldGate = new Promise((r) => { releaseOld = r; });

    const pOld = inflight.dedupe('k', async () => {
      await oldGate;
      return 'old';
    });

    inflight.clear();

    let releaseNew;
    const newGate = new Promise((r) => { releaseNew = r; });
    const pNew = inflight.dedupe('k', async () => {
      await newGate;
      return 'new';
    });

    releaseOld();
    assert.equal(await pOld, 'old');
    assert.equal(inflight.has('k'), true, 'new inflight entry must survive old cleanup');

    releaseNew();
    assert.equal(await pNew, 'new');
  });

  it('native hashQuery differentiates Map, Set, Uint8Array, undefined, functions, explain, raw, readConcern', () => {
    const e = createNativeEngine(100, 1024 * 1024);
    const h = (filter, options = {}) => e.hashQuery('db', 'col', 'find', filter, options, null);

    assert.notEqual(h({ a: new Set([1]) }), h({ a: new Set([2]) }));
    assert.notEqual(h({ a: new Map([['x', 1]]) }), h({ a: new Map([['x', 2]]) }));
    assert.notEqual(h({ a: new Uint8Array([1, 2]) }), h({ a: new Uint8Array([1, 3]) }));
    assert.notEqual(h({ a: undefined }), h({}));
    assert.notEqual(h({ $where: () => 1 }), h({ $where: () => 2 }));
    assert.notEqual(h({ a: 1 }, { explain: true }), h({ a: 1 }, {}));
    assert.notEqual(h({ a: 1 }, { raw: true }), h({ a: 1 }, {}));
    assert.notEqual(h({ a: 1 }, { readConcern: { level: 'majority' } }), h({ a: 1 }, {}));
    assert.notEqual(
      h({}, { sort: new Map([['a', 1], ['b', -1]]) }),
      h({}, { sort: new Map([['b', -1], ['a', 1]]) })
    );

    // Same query with different property order must match
    assert.equal(h({ a: 1, b: 2 }), h({ b: 2, a: 1 }));
    // Verify miss sentinel is returned for missing query
    assert.equal(e.getQuery('db', 'col', 'find', { missing: 1 }, {}, null, true), MISS_SENTINEL);
  });

  it('buildKey differentiates explain, raw, readConcern, Map, Set, undefined', () => {
    const base = { db: 'db', collection: 'col', op: 'findOne' };
    assert.notEqual(
      buildKey({ ...base, filter: { a: undefined } }).key,
      buildKey({ ...base, filter: {} }).key
    );
    assert.notEqual(
      buildKey({ ...base, options: { explain: 'executionStats' } }).key,
      buildKey({ ...base, options: {} }).key
    );
    assert.notEqual(
      buildKey({ ...base, options: { raw: true } }).key,
      buildKey({ ...base, options: {} }).key
    );
    assert.notEqual(
      buildKey({ ...base, options: { readConcern: { level: 'majority' } } }).key,
      buildKey({ ...base, options: {} }).key
    );
  });

  it('compresses large payloads with lz4 and zstd and significantly shrinks memory usage', () => {
    const payload = {
      _id: new ObjectId(),
      rows: Array.from({ length: 80 }, (_, i) => ({
        idx: i,
        status: 'active',
        region: 'us-east-1',
        notes: 'repeated-mongo-cache-payload-text-'.repeat(4),
      })),
    };

    const rawStore = new Store({ maxMemoryBytes: 10 * 1024 * 1024, compression: 'none' });
    const lz4Store = new Store({ maxMemoryBytes: 10 * 1024 * 1024, compression: 'lz4', compressMinBytes: 256 });
    const zstdStore = new Store({ maxMemoryBytes: 10 * 1024 * 1024, compression: 'zstd', compressMinBytes: 256 });

    rawStore.set('doc', payload, { ttlMs: 60_000, collection: 'db.col' });
    lz4Store.set('doc', payload, { ttlMs: 60_000, collection: 'db.col' });
    zstdStore.set('doc', payload, { ttlMs: 60_000, collection: 'db.col' });

    assert.ok(lz4Store.estimatedMemoryBytes < rawStore.estimatedMemoryBytes * 0.5, 'lz4 must shrink payload by >50%');
    assert.ok(zstdStore.estimatedMemoryBytes < lz4Store.estimatedMemoryBytes, 'zstd must compress smaller than lz4');

    const decLz4 = lz4Store.get('doc', true).value;
    const decZstd = zstdStore.get('doc', true).value;
    assert.ok(decLz4._id.equals(payload._id));
    assert.equal(decLz4.rows.length, 80);
    assert.equal(decZstd.rows[79].notes, payload.rows[79].notes);
  });

  it('supports disk-only storage mode with zero RAM payload storage, write eviction, and cleanup', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = path.join(os.tmpdir(), `mc_test_disk_${Date.now()}`);

    const store = new Store({
      maxMemoryBytes: 0,
      storage: 'disk',
      diskPath: dir,
      maxDiskBytes: 1024 * 1024,
      compression: 'lz4',
      compressMinBytes: 128,
    });

    const doc = { _id: new ObjectId(), text: 'nvme-disk-cache-'.repeat(30) };
    assert.equal(store.set('k1', doc, { ttlMs: 60_000, collection: 'db.col1' }), true);
    assert.equal(store.set('k2', { n: 42 }, { ttlMs: 60_000, collection: 'db.col2' }), true);

    assert.equal(store.ramEntryCount, 0);
    assert.equal(store.diskEntryCount, 2);
    assert.equal(store.estimatedMemoryBytes, 0);
    assert.ok(store.diskBytes > 0);
    assert.ok(fs.existsSync(path.join(dir, 'seg_1.mc')));

    const hit1 = store.get('k1', true).value;
    assert.ok(hit1._id.equals(doc._id));
    assert.equal(hit1.text, doc.text);
    assert.equal(store.get('k2', true).value.n, 42);

    store.evictCollection('db.col1');
    assert.equal(store.get('k1', true), undefined);
    assert.equal(store.diskEntryCount, 1);

    store.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('supports hybrid storage mode spilling LRU from RAM to disk and promoting back on hit', () => {
    // 1 entry ~ 224 + ~500 = ~724 bytes -> 1200B RAM holds 1 entry, spills older entries to disk
    const store = new Store({
      maxMemoryBytes: 1200,
      storage: 'hybrid',
      maxDiskBytes: 1024 * 1024,
      compression: 'none',
    });

    const p1 = { id: 1, pad: 'a'.repeat(500) };
    const p2 = { id: 2, pad: 'b'.repeat(500) };

    store.set('k1', p1, { ttlMs: 60_000, collection: 'db.items' });
    assert.equal(store.ramEntryCount, 1);
    assert.equal(store.diskEntryCount, 0);

    // Inserting k2 exceeds 1200B RAM -> spills k1 to disk!
    store.set('k2', p2, { ttlMs: 60_000, collection: 'db.items' });
    assert.equal(store.ramEntryCount, 1);
    assert.equal(store.diskEntryCount, 1);
    assert.equal(store.entryCount, 2);

    // Accessing k1 hits disk, promotes k1 back to RAM, and spills k2 to disk!
    const h1 = store.get('k1', true).value;
    assert.equal(h1.id, 1);
    assert.equal(h1.pad, p1.pad);
    assert.equal(store.ramEntryCount, 1);
    assert.equal(store.diskEntryCount, 1);

    // Evicting collection removes both RAM and disk entries
    store.evictCollection('db.items');
    assert.equal(store.entryCount, 0);
    assert.equal(store.diskBytes, 0);
    store.destroy();
  });

  it('two-tier _id point index isolates writes by _id and canonicalizes ObjectId/Int32', () => {
    const e = createNativeEngine({ maxMemoryMb: 16 });
    const oidA = new ObjectId();
    const oidB = new ObjectId();

    e.setQuery('db', 'col', 'findOne', { _id: oidA }, null, null, { _id: oidA, v: 1 }, 60_000, true);
    e.setQuery('db', 'col', 'findOne', { _id: oidA }, { projection: { v: 1 } }, null, { _id: oidA, v: 1 }, 60_000, true);
    e.setQuery('db', 'col', 'findOne', { _id: oidB }, null, null, { _id: oidB, v: 2 }, 60_000, true);
    e.setQuery('db', 'col', 'findOne', { _id: new Int32(1) }, null, null, { _id: 1, v: 'num' }, 60_000, true);
    e.setQuery('db', 'col', 'find', {}, {}, null, [{ v: 1 }, { v: 2 }], 60_000, true);
    e.setQuery('db', 'col', 'findOne', { tag: 'x' }, null, null, { _id: oidA, tag: 'x' }, 60_000, true);

    const gA0 = e.getQueryGeneration('db', 'db.col', 'findOne', { _id: oidA }, null);
    const gB0 = e.getQueryGeneration('db', 'db.col', 'findOne', { _id: oidB }, null);
    const gFind0 = e.getQueryGeneration('db', 'db.col', 'find', {}, {});

    // Point write on oidA must evict oidA (all projections), Tier-2 find, and non-_id findOne, while keeping oidB warm!
    e.invalidateWrite('db.col', { _id: oidA }, false);
    assert.equal(e.getQuery('db', 'col', 'findOne', { _id: oidA }, null, null, true), MISS_SENTINEL);
    assert.equal(e.getQuery('db', 'col', 'findOne', { _id: oidA }, { projection: { v: 1 } }, null, true), MISS_SENTINEL);
    assert.equal(e.getQuery('db', 'col', 'find', {}, {}, null, true), MISS_SENTINEL);
    assert.equal(e.getQuery('db', 'col', 'findOne', { tag: 'x' }, null, null, true), MISS_SENTINEL);

    assert.equal(e.getQuery('db', 'col', 'findOne', { _id: oidB }, null, null, true).v, 2);
    assert.equal(e.getQuery('db', 'col', 'findOne', { _id: new Int32(1) }, null, null, true).v, 'num');
    assert.notEqual(e.getQueryGeneration('db', 'db.col', 'findOne', { _id: oidA }, null), gA0);
    assert.equal(e.getQueryGeneration('db', 'db.col', 'findOne', { _id: oidB }, null), gB0);
    assert.notEqual(e.getQueryGeneration('db', 'db.col', 'find', {}, {}), gFind0);

    // Raw JS number _id: 1 write evicts Int32(1) point query
    e.invalidateWrite('db.col', 1, true);
    assert.equal(e.getQuery('db', 'col', 'findOne', { _id: new Int32(1) }, null, null, true), MISS_SENTINEL);
    assert.equal(e.getQuery('db', 'col', 'findOne', { _id: oidB }, null, null, true).v, 2);

    // Operator filter { _id: { $in: [...] } } falls back to full collection eviction + bulk gen bump
    const gB1 = e.getQueryGeneration('db', 'db.col', 'findOne', { _id: oidB }, null);
    e.invalidateWrite('db.col', { _id: { $in: [oidA, oidB] } }, false);
    assert.equal(e.getQuery('db', 'col', 'findOne', { _id: oidB }, null, null, true), MISS_SENTINEL);
    assert.notEqual(e.getQueryGeneration('db', 'db.col', 'findOne', { _id: oidB }, null), gB1);

    e.destroy();
  });

  it('two-tier _id invalidation works cleanly across hybrid RAM-to-disk spills', () => {
    const e = createNativeEngine({
      maxMemoryBytes: 1200,
      storage: 'hybrid',
      maxDiskBytes: 1024 * 1024,
      compression: 'none',
    });
    e.setQuery('db', 'col', 'findOne', { _id: 'a' }, null, null, { _id: 'a', pad: 'x'.repeat(500) }, 60_000, true);
    e.setQuery('db', 'col', 'findOne', { _id: 'b' }, null, null, { _id: 'b', pad: 'y'.repeat(500) }, 60_000, true);
    assert.equal(e.stats().ramEntryCount, 1);
    assert.equal(e.stats().diskEntryCount, 1);

    // Update _id: 'a' (which is currently on disk!) -> evicts 'a' from disk while keeping 'b' in RAM
    e.invalidateWrite('db.col', { _id: 'a' }, false);
    assert.equal(e.getQuery('db', 'col', 'findOne', { _id: 'a' }, null, null, true), MISS_SENTINEL);
    assert.equal(e.getQuery('db', 'col', 'findOne', { _id: 'b' }, null, null, true)._id, 'b');
    assert.equal(e.stats().entryCount, 1);
    e.destroy();
  });
});
