'use strict';

/**
 * test/helpers/mongo.js
 *
 * Shared test helper: starts an in-process MongoDB server and provides
 * factory functions for both a plain driver client and a mongocache client.
 */

const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient: DriverClient } = require('mongodb');
const { MongoClient: CachedClient } = require('../../src/index');

let mongod = null;
let _uri = null;

async function startMongo() {
  if (mongod) return _uri;
  mongod = await MongoMemoryServer.create();
  _uri = mongod.getUri();
  return _uri;
}

async function stopMongo() {
  if (mongod) {
    await mongod.stop();
    mongod = null;
    _uri = null;
  }
}

function getUri() {
  if (!_uri) throw new Error('MongoDB not started. Call startMongo() first.');
  return _uri;
}

/**
 * Creates a fresh CachedClient connected to the test MongoDB.
 * Uses a short default TTL and a unique database name to isolate tests.
 *
 * @param {object} cacheOpts - options.cache overrides
 * @returns {{ client: CachedMongoClient, db: CachedDb, cleanup: Function }}
 */
async function createCachedClient(cacheOpts = {}) {
  const uri = getUri();
  const dbName = `test_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const client = new CachedClient(uri, {
    cache: {
      defaultTtlMs: 5_000,
      maxEntries: 1_000,
      maxMemoryMb: 32,
      metrics: true,
      ...cacheOpts,
    },
  });
  await client.connect();
  const db = client.db(dbName);
  return {
    client,
    db,
    dbName,
    cleanup: async () => {
      try { await db.dropDatabase(); } catch {}
      await client.close();
    },
  };
}

/**
 * Creates a plain driver client for parity comparison.
 */
async function createDriverClient() {
  const uri = getUri();
  const dbName = `test_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const client = new DriverClient(uri);
  await client.connect();
  const db = client.db(dbName);
  return {
    client,
    db,
    dbName,
    cleanup: async () => {
      try { await db.dropDatabase(); } catch {}
      await client.close();
    },
  };
}

module.exports = { startMongo, stopMongo, getUri, createCachedClient, createDriverClient };
