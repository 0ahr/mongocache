'use strict';

/**
 * keys.js
 *
 * Turns a MongoDB operation and its arguments into a stable, deterministic
 * cache key.
 *
 * Steps:
 *   1. Build a canonical descriptor object from the operation parameters.
 *   2. Recursively sort object keys so { a:1, b:2 } and { b:2, a:1 } produce
 *      the same key.
 *   3. Serialize with EJSON (from the mongodb package) to handle BSON types
 *      correctly (ObjectId, Date, Decimal128, Long, Binary, RegExp, …).
 *   4. Hash the resulting string with SHA-256 so the final key is fixed-size.
 *
 * The canonical string is preserved in debug mode so collisions can be
 * investigated.
 */

const { createHash } = require('crypto');
const { EJSON } = require('bson');

// Properties from operation options that affect query results and must be
// part of the cache key.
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
 * Recursively sorts object keys so that two logically equal objects always
 * produce the same serialized form.
 *
 * Arrays are NOT sorted – array order is semantically significant in MongoDB
 * filters and pipelines.
 *
 * @param {*} val
 * @returns {*}
 */
function canonicalize(val) {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) return val.map(canonicalize);

  if (val && typeof val === 'object') {
    // Preserve BSON types as-is for EJSON serialization
    if (typeof val._bsontype === 'string') return val;
    if (val instanceof Date) return val;
    if (val instanceof RegExp) return val;
    if (val instanceof Buffer) return val;

    // Plain object: sort keys
    const sorted = {};
    for (const key of Object.keys(val).sort()) {
      sorted[key] = canonicalize(val[key]);
    }
    return sorted;
  }

  return val;
}

/**
 * Picks only the options that actually affect query results.
 *
 * @param {object} options
 * @returns {object}
 */
function pickResultOptions(options) {
  if (!options || typeof options !== 'object') return {};
  const out = {};
  for (const key of Object.keys(options)) {
    if (RESULT_AFFECTING_OPTIONS.has(key)) {
      out[key] = options[key];
    }
  }
  return out;
}

/**
 * Builds a cache key string for a read operation.
 *
 * @param {object} params
 * @param {string}  params.db         - database name
 * @param {string}  params.collection - collection name
 * @param {string}  params.op         - operation name (e.g. 'findOne')
 * @param {*}       params.filter     - query filter
 * @param {object}  params.options    - driver options (projection, sort, …)
 * @param {string|null} params.scope  - user-scope string (section 13)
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
 * Builds a cache key for a `find()` cursor, which accumulates its parameters
 * through chained modifier calls.
 *
 * @param {object} cursorState - the recorded state from CachedCursor
 * @param {string|null} scope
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
    },
    scope,
  });
}

module.exports = { buildKey, buildCursorKey, canonicalize, pickResultOptions };
