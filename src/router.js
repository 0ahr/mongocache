'use strict';

/**
 * src/router.js
 *
 * Operation classification reference tables.
 */

const CACHEABLE_READS = new Set([
  'findOne',
  'countDocuments',
  'estimatedDocumentCount',
  'distinct',
]);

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

const SCHEMA_MUTATING = new Set([
  'createIndex',
  'createIndexes',
  'dropIndex',
  'dropIndexes',
  'drop',
  'rename',
  'createSearchIndex',
  'createSearchIndexes',
  'updateSearchIndex',
  'dropSearchIndex',
]);

const SCHEMA_READ = new Set([
  'listIndexes',
  'indexes',
  'indexExists',
  'indexInformation',
  'listSearchIndexes',
]);

const PASSTHROUGH = new Set([
  'watch',
  'initializeOrderedBulkOp',
  'initializeUnorderedBulkOp',
  'options',
  'isCapped',
]);

const AGGREGATE_WRITE_STAGES = new Set(['$out', '$merge']);

/**
 * Classifies an operation name and its arguments.
 *
 * @param {string} method
 * @param {Array}  [args]
 * @returns {'find'|'cacheable_read'|'write'|'schema_mutating'|'schema_read'|'passthrough'}
 */
function classify(method, args = []) {
  if (method === 'find') return 'find';

  if (method === 'aggregate') {
    const pipeline = Array.isArray(args[0]) ? args[0] : [];
    for (let i = 0; i < pipeline.length; i++) {
      const stage = pipeline[i];
      if (stage && typeof stage === 'object') {
        for (const k of Object.keys(stage)) {
          if (AGGREGATE_WRITE_STAGES.has(k)) return 'write';
        }
      }
    }
    return 'cacheable_read';
  }

  if (CACHEABLE_READS.has(method)) return 'cacheable_read';
  if (WRITES.has(method)) return 'write';
  if (SCHEMA_MUTATING.has(method)) return 'schema_mutating';
  if (SCHEMA_READ.has(method)) return 'schema_read';
  if (PASSTHROUGH.has(method)) return 'passthrough';

  return 'passthrough';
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
