'use strict';

/**
 * invalidation/write.js
 *
 * Write-triggered eviction.
 *
 * After a successful write to a collection, every cache entry for that
 * collection is removed and the collection's generation number is incremented.
 *
 * The generation increment is essential: it prevents in-flight reads that
 * started before the write from storing their (now stale) results after the
 * eviction completes.
 */

/**
 * Evicts all cache entries for a collection after a write.
 *
 * @param {Store}       store
 * @param {Generations} generations
 * @param {string}      collectionKey - "<db>.<collection>"
 * @param {Metrics|null} metrics
 */
function evictOnWrite(store, generations, collectionKey, metrics) {
  store.evictCollection(collectionKey, 'write');
  generations.increment(collectionKey);
  // Note: individual eviction metric events are recorded inside store.evictCollection
  // via the metrics passed to the Store constructor.
}

module.exports = { evictOnWrite };
