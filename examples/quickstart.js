'use strict';

/**
 * examples/quickstart.js
 *
 * Demonstrates basic usage of mongocache as a drop-in replacement
 * for the official mongodb driver.
 */

const { MongoClient } = require('../src/index');

async function main() {
  const uri = process.env.MONGO_URI || 'mongodb://localhost:27017';
  const client = new MongoClient(uri, {
    cache: {
      maxEntries: 10_000,
      defaultTtlMs: 30_000, // 30 seconds
      maxMemoryMb: 128,
    },
  });

  await client.connect();
  console.log('Connected to MongoDB via mongocache');

  const db = client.db('mongocache_demo');
  const users = db.collection('users');

  // Insert test data
  await users.deleteMany({});
  await users.insertOne({ id: 1, name: 'Alice', role: 'admin' });

  // 1. Cache Miss (queries MongoDB, saves to cache)
  console.time('First read (miss)');
  const u1 = await users.findOne({ id: 1 });
  console.timeEnd('First read (miss)');
  console.log('User:', u1.name);

  // 2. Cache Hit (served instantly from memory)
  console.time('Second read (HIT)');
  const u2 = await users.findOne({ id: 1 });
  console.timeEnd('Second read (HIT)');
  console.log('User:', u2.name);

  // 3. Write operation (writes to DB and automatically evicts cache)
  await users.updateOne({ id: 1 }, { $set: { name: 'Alice Smith' } });
  console.log('Updated user in MongoDB and invalidated cache');

  // 4. Cache Miss (fetches fresh data from MongoDB)
  console.time('Third read after write (fresh)');
  const u3 = await users.findOne({ id: 1 });
  console.timeEnd('Third read after write (fresh)');
  console.log('Updated user name:', u3.name);

  // Inspect metrics
  console.log('\nCache stats:', client.cacheStats());

  await client.close();
}

if (require.main === module) {
  main().catch(console.error);
}
