'use strict';

/**
 * router.js
 *
 * Method classification tables. Each Collection method belongs to exactly one
 * of these categories:
 *
 *   CACHEABLE_READ   – check cache first; query DB on miss; store result
 *   WRITE            – go to DB; on success evict the collection cache
 *   PASSTHROUGH      – forward to driver, no caching, no eviction
 *   SCHEMA_MUTATING  – forward to driver; evict collection cache on success
 *   SCHEMA_READ      – forward to driver; no eviction (read-only index ops)
 *
 * Any method not in these tables is a PASSTHROUGH by default (safe default).
 */

/** Operations that may be served from the cache. */
const CACHEABLE_READS = new Set([
  'findOne',
  'countDocuments',
  'estimatedDocumentCount',
  'distinct',
  // 'find' is special: handled via cursor wrapping, not here
  // 'aggregate' is classified dynamically based on pipeline content
]);

/**
 * Write operations that evict the collection cache on success.
 * Note: aggregate with $out/$merge is handled dynamically.
 */
const WRITES = new Set([
  'insertOne',
  'insertMany',
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'bulkWrite',
]);

/** Index/schema mutations that evict the collection cache on success. */
const SCHEMA_MUTATING = new Set([
  'createIndex',
  'createIndexes',
  'dropIndex',
  'dropIndexes',
  'drop',
  'rename',
  // Atlas Search index methods
  'createSearchIndex',
  'createSearchIndexes',
  'updateSearchIndex',
  'dropSearchIndex',
]);

/** Read-only index operations – pass through without eviction. */
const SCHEMA_READ = new Set([
  'listIndexes',
  'indexes',
  'indexExists',
  'indexInformation',
  'listSearchIndexes',
]);

/** Always pass through to the driver with no caching or eviction. */
const PASSTHROUGH = new Set([
  'watch',
  'initializeOrderedBulkOp',
  'initializeUnorderedBulkOp',
  'options',
  'isCapped',
]);

/**
 * Aggregate pipeline write-stage names. If a pipeline contains any of these,
 * the aggregate call is treated as a write.
 */
const AGGREGATE_WRITE_STAGES = new Set(['$out', '$merge']);

/**
 * Classifies a method call on a Collection.
 *
 * @param {string} method  - method name
 * @param {Array}  args    - method arguments (used for 'aggregate')
 * @returns {'cacheable_read'|'write'|'schema_mutating'|'schema_read'|'passthrough'}
 */
function classify(method, args) {
  if (method === 'find') return 'find'; // handled separately via cursor

  if (method === 'aggregate') {
    return classifyAggregate(args);
  }

  if (CACHEABLE_READS.has(method)) return 'cacheable_read';
  if (WRITES.has(method)) return 'write';
  if (SCHEMA_MUTATING.has(method)) return 'schema_mutating';
  if (SCHEMA_READ.has(method)) return 'schema_read';
  if (PASSTHROUGH.has(method)) return 'passthrough';

  // Safe default: unknown methods are always pass-through
  return 'passthrough';
}

function classifyAggregate(args) {
  const pipeline = Array.isArray(args[0]) ? args[0] : [];
  for (const stage of pipeline) {
    if (stage && typeof stage === 'object') {
      for (const key of Object.keys(stage)) {
        if (AGGREGATE_WRITE_STAGES.has(key)) return 'write';
      }
    }
  }
  return 'cacheable_read';
}

module.exports = {
  classify,
  CACHEABLE_READS,
  WRITES,
  SCHEMA_MUTATING,
  SCHEMA_READ,
  PASSTHROUGH,
  AGGREGATE_WRITE_STAGES,
};
