'use strict';

/**
 * src/index.js
 *
 * Public exports for mongocache.
 *
 * Usage (drop-in replacement for the official mongodb driver):
 *
 *   // Before:
 *   const { MongoClient } = require('mongodb');
 *
 *   // After:
 *   const { MongoClient } = require('mongocache');
 *
 * Everything else – ObjectId, BSON types, errors, etc. – is re-exported
 * from the real mongodb package so callers never need to import from two
 * places.
 */

const driver = require('mongodb');
const { CachedMongoClient } = require('./client');
const { CachedDb } = require('./db');
const { CachedCollection } = require('./collection');

// Re-export MongoClient, Db, Collection under standard names
module.exports = {
  ...driver,                       // re-export everything from the real driver
  MongoClient: CachedMongoClient,  // override with our wrapper
  Db: CachedDb,
  Collection: CachedCollection,
};
