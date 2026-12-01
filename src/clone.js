'use strict';

/**
 * src/clone.js
 *
 * Fast and BSON-safe deep clone utility.
 *
 * Requirements:
 *   - Return independent copies of documents and subdocuments so callers cannot
 *     accidentally mutate the shared in-process cache.
 *   - Correctly preserve BSON types (ObjectId, Long, Decimal128, Binary, Timestamp,
 *     Date, etc.) with their full prototypes, constructors, and methods.
 *     (Native structuredClone strips custom BSON class prototypes, which breaks
 *     doc._id.toHexString(), doc._id.equals(), etc.).
 *   - Maximize performance on the hot path (plain JSON-like objects and arrays).
 */

/**
 * Recursively clones a value while preserving BSON types and JavaScript primitives.
 *
 * @param {*} val
 * @returns {*}
 */
function deepClone(val) {
  if (val === null || val === undefined) return val;

  const type = typeof val;
  if (type !== 'object') return val; // primitives (number, string, boolean, symbol, bigint)

  // Fast path for Date
  if (val instanceof Date) {
    return new Date(val.getTime());
  }

  // Fast path for Buffer
  if (Buffer.isBuffer(val)) {
    return Buffer.from(val);
  }

  // Fast path for RegExp
  if (val instanceof RegExp) {
    return new RegExp(val.source, val.flags);
  }

  // BSON types preservation
  if (val._bsontype) {
    switch (val._bsontype) {
      case 'ObjectId':
        return new val.constructor(val.id);
      case 'Binary':
        return new val.constructor(Buffer.from(val.buffer), val.sub_type);
      case 'Long':
        return new val.constructor(val.low, val.high, val.unsigned);
      case 'Decimal128':
        return new val.constructor(val.bytes);
      case 'Timestamp':
        return new val.constructor(val);
      default:
        // Other BSON types (e.g. MinKey, MaxKey, BSONSymbol, Int32, Double) are
        // immutable value representations; return directly to preserve prototype.
        return val;
    }
  }

  // Arrays
  if (Array.isArray(val)) {
    const len = val.length;
    const copy = new Array(len);
    for (let i = 0; i < len; i++) {
      copy[i] = deepClone(val[i]);
    }
    return copy;
  }

  // Plain objects (standard MongoDB documents and subdocuments)
  if (val.constructor === Object || val.constructor === undefined) {
    const proto = Object.getPrototypeOf(val);
    const copy = proto === null ? Object.create(null) : {};
    const keys = Object.keys(val);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      copy[key] = deepClone(val[key]);
    }
    return copy;
  }

  // Fallback for Map
  if (val instanceof Map) {
    const copy = new Map();
    for (const [k, v] of val.entries()) {
      copy.set(deepClone(k), deepClone(v));
    }
    return copy;
  }

  // Fallback for Set
  if (val instanceof Set) {
    const copy = new Set();
    for (const v of val) {
      copy.add(deepClone(v));
    }
    return copy;
  }

  // If object is an instance of an unknown custom class, return as-is rather
  // than running structuredClone which destroys prototypes.
  return val;
}

module.exports = { deepClone };
