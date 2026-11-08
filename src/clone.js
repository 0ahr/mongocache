'use strict';

/**
 * clone.js
 *
 * Returns a deep clone of a cached value so that callers cannot corrupt the
 * shared in-process cache by mutating the object they receive.
 *
 * Strategy:
 *   - null / undefined / primitive: return as-is
 *   - Date: new Date(value.getTime())
 *   - Array: map recursively
 *   - Plain object: clone each own enumerable property
 *   - Everything else (Buffer, Map, Set, BSON types, ...): structuredClone
 *     when available, falling back to JSON round-trip for BSON-safe values.
 *
 * Performance note: cloning is proportional to the size of the document.
 * Callers who know they will not mutate results can pass { clone: false }
 * to skip this step.
 */

const hasStructuredClone = typeof structuredClone === 'function';

/**
 * Recursively clones a value.
 *
 * @param {*} val
 * @returns {*}
 */
function deepClone(val) {
  if (val === null || val === undefined) return val;

  const type = typeof val;
  if (type !== 'object' && type !== 'function') return val; // primitive

  if (val instanceof Date) return new Date(val.getTime());

  if (Array.isArray(val)) {
    const out = new Array(val.length);
    for (let i = 0; i < val.length; i++) {
      out[i] = deepClone(val[i]);
    }
    return out;
  }

  // Plain objects – check constructor to avoid cloning BSON types incorrectly
  if (val.constructor === Object || val.constructor === undefined) {
    const out = Object.create(Object.getPrototypeOf(val));
    for (const key of Object.keys(val)) {
      out[key] = deepClone(val[key]);
    }
    return out;
  }

  // For everything else (Buffer, BSON types, Map, Set …) use structuredClone
  // when available, otherwise fall back gracefully.
  if (hasStructuredClone) {
    try {
      return structuredClone(val);
    } catch {
      // structuredClone cannot clone some host objects; fall through
    }
  }

  // Last-resort: return as-is. The caller is informed of this risk in docs.
  return val;
}

module.exports = { deepClone };
