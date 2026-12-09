'use strict';

/**
 * test/unit/keys.test.js
 *
 * Tests for cache key generation:
 *   - property order does not change the key
 *   - EJSON type safety (string "5" vs number 5)
 *   - ObjectId vs string forms produce different keys
 *   - scope changes the key
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { buildKey, canonicalize } = require('../../src/engine');

describe('keys - canonicalize', () => {
  it('sorts object keys so property order does not matter', () => {
    const a = canonicalize({ z: 1, a: 2, m: 3 });
    const b = canonicalize({ a: 2, m: 3, z: 1 });
    assert.deepEqual(a, b);
    assert.deepEqual(Object.keys(a), ['a', 'm', 'z']);
  });

  it('sorts nested objects recursively', () => {
    const a = canonicalize({ outer: { z: 1, a: 2 } });
    const b = canonicalize({ outer: { a: 2, z: 1 } });
    assert.deepEqual(a, b);
  });

  it('preserves array order', () => {
    const a = canonicalize([1, 2, 3]);
    const b = canonicalize([3, 2, 1]);
    // arrays keep their order
    assert.deepEqual(a, [1, 2, 3]);
    assert.deepEqual(b, [3, 2, 1]);
    assert.notDeepEqual(a, b);
  });

  it('leaves primitives unchanged', () => {
    assert.equal(canonicalize(42), 42);
    assert.equal(canonicalize('hello'), 'hello');
    assert.equal(canonicalize(null), null);
    assert.equal(canonicalize(true), true);
  });
});

describe('keys - buildKey', () => {
  const base = { db: 'test', collection: 'users', op: 'findOne' };

  it('produces the same key for property-reordered filters', () => {
    const k1 = buildKey({ ...base, filter: { a: 1, b: 2 } });
    const k2 = buildKey({ ...base, filter: { b: 2, a: 1 } });
    assert.equal(k1.key, k2.key);
  });

  it('produces different keys for string vs number values', () => {
    const k1 = buildKey({ ...base, filter: { id: '5' } });
    const k2 = buildKey({ ...base, filter: { id: 5 } });
    assert.notEqual(k1.key, k2.key);
  });

  it('produces different keys for ObjectId vs its hex string', () => {
    const oid = new ObjectId('000000000000000000000001');
    const k1 = buildKey({ ...base, filter: { _id: oid } });
    const k2 = buildKey({ ...base, filter: { _id: '000000000000000000000001' } });
    assert.notEqual(k1.key, k2.key);
  });

  it('produces different keys for different operations', () => {
    const k1 = buildKey({ ...base, op: 'findOne' });
    const k2 = buildKey({ ...base, op: 'countDocuments' });
    assert.notEqual(k1.key, k2.key);
  });

  it('produces different keys for different collections', () => {
    const k1 = buildKey({ ...base, collection: 'users' });
    const k2 = buildKey({ ...base, collection: 'orders' });
    assert.notEqual(k1.key, k2.key);
  });

  it('produces different keys for different scopes', () => {
    const k1 = buildKey({ ...base, scope: 'userA' });
    const k2 = buildKey({ ...base, scope: 'userB' });
    assert.notEqual(k1.key, k2.key);
  });

  it('produces the same key when scope is null vs undefined', () => {
    const k1 = buildKey({ ...base, scope: null });
    const k2 = buildKey({ ...base, scope: undefined });
    assert.equal(k1.key, k2.key);
  });

  it('produces different keys for different sort options', () => {
    const k1 = buildKey({ ...base, options: { sort: { name: 1 } } });
    const k2 = buildKey({ ...base, options: { sort: { name: -1 } } });
    assert.notEqual(k1.key, k2.key);
  });

  it('ignores non-result-affecting options like readConcern level', () => {
    // 'readConcern' is not in the RESULT_AFFECTING_OPTIONS set that matters for the key
    // but 'readPreference' is
    const k1 = buildKey({ ...base, options: { readPreference: 'primary' } });
    const k2 = buildKey({ ...base, options: { readPreference: 'primary', unknownOpt: true } });
    // unknownOpt should be ignored
    assert.equal(k1.key, k2.key);
  });

  it('returns a 64-char hex string (SHA-256)', () => {
    const { key } = buildKey({ ...base });
    assert.match(key, /^[0-9a-f]{64}$/);
  });

  it('includes the canonical string in debug output', () => {
    const { canonical } = buildKey({ ...base, filter: { id: 1 } });
    assert.equal(typeof canonical, 'string');
    assert.ok(canonical.includes('findOne'));
  });
});
