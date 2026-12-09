'use strict';

/**
 * test/unit/clone.test.js
 *
 * Tests that deepClone returns independent copies and preserves BSON types.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId, Long, Decimal128, Binary, Timestamp } = require('mongodb');
const { deepClone } = require('../../src/engine');

describe('deepClone', () => {
  it('clones a plain object', () => {
    const orig = { a: 1, b: { c: 2 } };
    const clone = deepClone(orig);
    assert.deepEqual(orig, clone);
    clone.b.c = 999;
    assert.equal(orig.b.c, 2, 'mutation of clone must not affect original');
  });

  it('clones an array of objects', () => {
    const orig = [{ x: 1 }, { x: 2 }];
    const clone = deepClone(orig);
    assert.deepEqual(orig, clone);
    clone[0].x = 999;
    assert.equal(orig[0].x, 1, 'mutation of clone array must not affect original');
  });

  it('clones a Date', () => {
    const d = new Date('2024-01-01');
    const clone = deepClone(d);
    assert.ok(clone instanceof Date);
    assert.equal(clone.getTime(), d.getTime());
    clone.setFullYear(2000);
    assert.equal(d.getFullYear(), 2024, 'mutation must not affect original');
  });

  it('preserves ObjectId prototype, methods, and values', () => {
    const oid = new ObjectId();
    const doc = { _id: oid, title: 'Item' };
    const clone = deepClone(doc);

    assert.ok(clone._id instanceof ObjectId, 'cloned _id must remain an instance of ObjectId');
    assert.equal(typeof clone._id.toHexString, 'function', 'toHexString method must exist');
    assert.equal(clone._id.toHexString(), oid.toHexString());
    assert.ok(clone._id.equals(oid));
  });

  it('preserves other BSON types (Long, Decimal128, Binary, Timestamp)', () => {
    const long = Long.fromNumber(42);
    const dec = Decimal128.fromString('19.99');
    const bin = new Binary(Buffer.from('hello'));
    const ts = new Timestamp({ t: 100, i: 1 });

    const doc = { long, dec, bin, ts };
    const clone = deepClone(doc);

    assert.ok(clone.long instanceof Long);
    assert.equal(clone.long.toString(), '42');

    assert.ok(clone.dec instanceof Decimal128);
    assert.equal(clone.dec.toString(), '19.99');

    assert.ok(clone.bin instanceof Binary);
    assert.ok(clone.bin.buffer.equals(Buffer.from('hello')));

    assert.ok(clone.ts instanceof Timestamp);
  });

  it('returns primitives as-is', () => {
    assert.equal(deepClone(42), 42);
    assert.equal(deepClone('hello'), 'hello');
    assert.equal(deepClone(null), null);
    assert.equal(deepClone(undefined), undefined);
    assert.equal(deepClone(true), true);
  });

  it('handles nested arrays correctly', () => {
    const orig = { tags: ['a', 'b', 'c'] };
    const clone = deepClone(orig);
    clone.tags.push('d');
    assert.equal(orig.tags.length, 3, 'push on clone must not affect original');
  });

  it('handles empty object and array', () => {
    assert.deepEqual(deepClone({}), {});
    assert.deepEqual(deepClone([]), []);
  });
});
