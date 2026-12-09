'use strict';

/**
 * src/index.js
 *
 * Public exports for mongocache.
 * Drop-in replacement for the official mongodb driver with C++20 native caching engine.
 */

const driver = require('mongodb');
const {
  CachedMongoClient,
  CachedDb,
  CachedCollection,
  CachedFindCursor,
  CachedAggregationCursor,
} = require('./driver');

module.exports = {
  ...driver,
  MongoClient: CachedMongoClient,
  Db: CachedDb,
  Collection: CachedCollection,
  FindCursor: CachedFindCursor,
  AggregationCursor: CachedAggregationCursor,
};
