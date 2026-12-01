'use strict';

/**
 * src/keys.js
 *
 * Deterministic EJSON cache key generation:
 *   1. Normalizes and extracts result-affecting query parameters.
 *   2. Recursively sorts plain object keys so that property order ({ a: 1, b: 2 }
 *      vs { b: 2, a: 1 }) produces identical keys.
 *   3. Serializes via MongoDB's EJSON (Canonical mode, relaxed: false) to preserve
 *      BSON types (ObjectId, Long, Date, Decimal128, Binary, RegExp, etc.).
 *   4. Generates a fixed-length 64-character SHA-256 hex digest for O(1) map keys.
 */

const { createHash } = require('crypto');
const { EJSON } = require('bson');

// Driver options that alter the query results and must be included in the cache key
const RESULT_AFFECTING_OPTIONS = new Set([
  'projection',
  'sort',
  'limit',
  'skip',
  'hint',
  'collation',
  'readPreference',
  'maxTimeMS',
  'allowDiskUse',
  'let',
  'comment',
  'batchSize',
]);

/**
 * Recursively sorts plain object keys. Arrays are preserved as-is.
 * BSON types, Dates, RegExps, Buffers are preserved for EJSON serialization.
 *
 * @param {*} val
 * @returns {*}
 */
function canonicalize(val) {
  if (val === null || val === undefined) return val;

  if (Array.isArray(val)) {
    return val.map(canonicalize);
  }

  if (typeof val === 'object') {
    if (typeof val._bsontype === 'string') return val;
    if (val instanceof Date || val instanceof RegExp || Buffer.isBuffer(val)) return val;

    const sorted = {};
    const keys = Object.keys(val).sort();
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      sorted[k] = canonicalize(val[k]);
    }
    return sorted;
  }

  return val;
}

/**
 * Extracts only result-affecting options from driver options.
 *
 * @param {object} options
 * @returns {object}
 */
function pickResultOptions(options) {
  if (!options || typeof options !== 'object') return {};
  const out = {};
  const keys = Object.keys(options);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (RESULT_AFFECTING_OPTIONS.has(k)) {
      out[k] = options[k];
    }
  }
  return out;
}

/**
 * Builds a deterministic cache key for an operation.
 *
 * @param {object} params
 * @param {string} params.db
 * @param {string} params.collection
 * @param {string} params.op
 * @param {*}      [params.filter]
 * @param {object} [params.options]
 * @param {string|null} [params.scope]
 * @returns {{ key: string, canonical: string }}
 */
function buildKey({ db, collection, op, filter = {}, options = {}, scope = null }) {
  const descriptor = {
    db,
    collection,
    op,
    filter: canonicalize(filter),
    options: canonicalize(pickResultOptions(options)),
  };

  if (scope !== null && scope !== undefined) {
    descriptor.scope = scope;
  }

  const canonical = EJSON.stringify(descriptor, { relaxed: false });
  const key = createHash('sha256').update(canonical).digest('hex');
  return { key, canonical };
}

/**
 * Builds a deterministic cache key for a Find cursor.
 *
 * @param {object} cursorState
 * @param {string|null} [scope]
 * @returns {{ key: string, canonical: string }}
 */
function buildCursorKey(cursorState, scope = null) {
  return buildKey({
    db: cursorState.db,
    collection: cursorState.collection,
    op: 'find',
    filter: cursorState.filter,
    options: {
      projection: cursorState.projection,
      sort: cursorState.sort,
      limit: cursorState.limit,
      skip: cursorState.skip,
      hint: cursorState.hint,
      collation: cursorState.collation,
      batchSize: cursorState.batchSize,
      maxTimeMS: cursorState.maxTimeMS,
      comment: cursorState.comment,
      allowDiskUse: cursorState.allowDiskUse,
      readPreference: cursorState.readPreference,
      let: cursorState.let,
    },
    scope,
  });
}

module.exports = {
  buildKey,
  buildCursorKey,
  canonicalize,
  pickResultOptions,
  RESULT_AFFECTING_OPTIONS,
};
