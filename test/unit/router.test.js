'use strict';

/**
 * test/unit/router.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { classify } = require('../../src/router');

describe('router - classify', () => {
  it('classifies cacheable reads', () => {
    for (const method of ['findOne', 'countDocuments', 'estimatedDocumentCount', 'distinct']) {
      assert.equal(classify(method, []), 'cacheable_read', `${method} should be cacheable_read`);
    }
  });

  it('classifies find separately', () => {
    assert.equal(classify('find', []), 'find');
  });

  it('classifies writes', () => {
    for (const method of ['insertOne', 'insertMany', 'updateOne', 'updateMany',
      'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndUpdate',
      'findOneAndReplace', 'findOneAndDelete', 'bulkWrite']) {
      assert.equal(classify(method, []), 'write', `${method} should be write`);
    }
  });

  it('classifies aggregate without write stages as cacheable_read', () => {
    const pipeline = [{ $match: { x: 1 } }, { $group: { _id: '$x', count: { $sum: 1 } } }];
    assert.equal(classify('aggregate', [pipeline]), 'cacheable_read');
  });

  it('classifies aggregate with $out as write', () => {
    const pipeline = [{ $match: {} }, { $out: 'output_collection' }];
    assert.equal(classify('aggregate', [pipeline]), 'write');
  });

  it('classifies aggregate with $merge as write', () => {
    const pipeline = [{ $match: {} }, { $merge: { into: 'target' } }];
    assert.equal(classify('aggregate', [pipeline]), 'write');
  });

  it('classifies schema-mutating operations', () => {
    for (const method of ['createIndex', 'createIndexes', 'dropIndex', 'dropIndexes', 'drop', 'rename']) {
      assert.equal(classify(method, []), 'schema_mutating', `${method} should be schema_mutating`);
    }
  });

  it('classifies schema-read operations', () => {
    for (const method of ['listIndexes', 'indexes', 'indexExists', 'indexInformation']) {
      assert.equal(classify(method, []), 'schema_read', `${method} should be schema_read`);
    }
  });

  it('classifies passthrough operations', () => {
    for (const method of ['watch', 'initializeOrderedBulkOp', 'initializeUnorderedBulkOp']) {
      assert.equal(classify(method, []), 'passthrough', `${method} should be passthrough`);
    }
  });

  it('classifies unknown methods as passthrough', () => {
    assert.equal(classify('someFutureMethod', []), 'passthrough');
    assert.equal(classify('nonExistentOp', []), 'passthrough');
  });
});
