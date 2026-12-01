'use strict';

/**
 * src/index.js
 *
 * Public exports for mongocache.
 *
 * Drop-in replacement for the official mongodb driver:
 *
 *   const { MongoClient, ObjectId } = require('mongocache');
 */

const driver = require('mongodb');
const { CachedMongoClient } = require('./client');
const { CachedDb } = require('./db');
const { CachedCollection } = require('./collection');

module.exports = {
  ...driver,
  MongoClient: CachedMongoClient,
  Db: CachedDb,
  Collection: CachedCollection,
};
