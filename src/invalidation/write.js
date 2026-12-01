'use strict';

/**
 * src/invalidation/write.js
 *
 * Write-triggered cache eviction.
 * Evicts all cached entries for a collection and increments its generation counter.
 */

function evictOnWrite(store, generations, collectionKey, metrics = null) {
  store.evictCollection(collectionKey, 'write');
  generations.increment(collectionKey);
}

module.exports = { evictOnWrite };
