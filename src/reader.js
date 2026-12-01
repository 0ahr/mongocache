'use strict';

/**
 * src/reader.js
 *
 * Unified caching read pipeline.
 *
 * Eliminates code duplication across CachedCollection, CachedCursor, and
 * CachedAggregationCursor. Guarantees consistent handling of:
 *   - Bypass & session checks
 *   - Cache hit / miss lookup
 *   - Thundering herd / stampede protection (InFlight deduplication)
 *   - Error tracking in metrics
 *   - Race condition prevention (Generations counter)
 *   - Generation rejection eviction metrics
 *   - Zero redundant double-cloning on cache misses
 */

const { buildKey, buildCursorKey } = require('./keys');
const { deepClone } = require('./clone');

/**
 * Executes a cache-aware read operation.
 *
 * @param {object} params
 * @param {object} params.engine
 * @param {string} params.collKey
 * @param {string} params.collName
 * @param {string} [params.cacheKey]
 * @param {object} [params.keyParams]
 * @param {object} [params.callOptions]
 * @param {() => Promise<*>} params.driverCall
 * @returns {Promise<*>}
 */
async function executeCachedRead({
  engine,
  collKey,
  collName,
  cacheKey = null,
  keyParams = null,
  callOptions = {},
  driverCall,
}) {
  const { store, inflight, generations, config, metrics } = engine;

  const bypass = callOptions.cache === false;
  const hasSession = Boolean(
    callOptions.session ||
    (keyParams && keyParams.options && keyParams.options.session) ||
    (keyParams && keyParams.cursorState && keyParams.cursorState.session)
  );
  const isEnabled = config.enabled;

  if (bypass || !isEnabled || hasSession) {
    if (metrics && bypass) metrics.bypass();
    try {
      return await driverCall();
    } catch (err) {
      if (metrics) metrics.error();
      throw err;
    }
  }

  let key = cacheKey;
  if (!key) {
    if (keyParams.isCursor) {
      key = buildCursorKey(keyParams.cursorState, keyParams.scope).key;
    } else {
      key = buildKey(keyParams).key;
    }
  }

  const ttlMs = callOptions.cacheTtlMs ?? config.defaultTtlMs;
  const shouldClone = callOptions.clone !== false && config.clone !== false;

  const timer = metrics ? metrics.startTimer() : null;
  const cached = store.get(key);

  if (cached) {
    if (metrics) {
      metrics.hit(collName);
      timer.end('hit');
    }
    return shouldClone ? deepClone(cached.value) : cached.value;
  }

  if (metrics) metrics.miss(collName);

  const genBefore = generations.get(collKey);
  const inflightKey = `${key}:${genBefore}`;

  let result;
  let isLeader;
  try {
    ({ result, isLeader } = await inflight.dedupeWithRole(inflightKey, driverCall, metrics));
  } catch (err) {
    if (metrics) metrics.error();
    throw err;
  }

  if (timer) timer.end('miss');

  if (isLeader) {
    const genAfter = generations.get(collKey);
    if (genBefore === genAfter) {
      // Store a clone so caller mutations cannot corrupt cache
      store.set(key, shouldClone ? deepClone(result) : result, {
        ttlMs,
        collection: collKey,
      });
    } else if (metrics) {
      // A write intervened during the read! Record generation rejection
      metrics.evict('generation');
    }
    return result;
  }

  // Waiters joined the leader's in-flight promise; clone for them so concurrent
  // callers cannot mutate each other's returned object.
  return shouldClone ? deepClone(result) : result;
}

module.exports = { executeCachedRead };
