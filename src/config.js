'use strict';

/**
 * config.js
 *
 * Loads and validates configuration from environment variables and code-level
 * options. Code-level options always override environment variables.
 *
 * Environment variables:
 *   MONGOCACHE_ENABLED          - 'true'|'false'          (default: true)
 *   MONGOCACHE_DEFAULT_TTL_MS   - positive integer ms      (default: 30000)
 *   MONGOCACHE_MAX_ENTRIES      - positive integer          (default: 10000)
 *   MONGOCACHE_MAX_MEMORY_MB    - positive integer mb       (default: 128)
 *   MONGOCACHE_CHANGE_STREAMS   - 'true'|'false'           (default: false)
 *   MONGOCACHE_METRICS          - 'true'|'false'           (default: true)
 */

const DEFAULTS = {
  enabled: true,
  defaultTtlMs: 30_000,
  maxEntries: 10_000,
  maxMemoryMb: 128,
  changeStreams: false,
  metrics: true,
  clone: true,
};

function parseBool(val, name) {
  if (val === undefined || val === null) return undefined;
  if (val === 'true' || val === true) return true;
  if (val === 'false' || val === false) return false;
  throw new Error(`mongocache: invalid value for ${name}: ${val} (expected 'true' or 'false')`);
}

function parsePositiveInt(val, name) {
  if (val === undefined || val === null) return undefined;
  const n = Number(val);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`mongocache: invalid value for ${name}: ${val} (expected a positive integer)`);
  }
  return n;
}

/**
 * Builds a resolved config object by merging:
 *   1. DEFAULTS
 *   2. Environment variables
 *   3. Code-level options (the `cache` property passed to MongoClient)
 *
 * @param {object|undefined} codeOptions - options.cache from MongoClient constructor
 * @returns {object} resolved config
 */
function resolveConfig(codeOptions = {}) {
  const env = process.env;

  const fromEnv = {
    enabled: parseBool(env.MONGOCACHE_ENABLED, 'MONGOCACHE_ENABLED'),
    defaultTtlMs: parsePositiveInt(env.MONGOCACHE_DEFAULT_TTL_MS, 'MONGOCACHE_DEFAULT_TTL_MS'),
    maxEntries: parsePositiveInt(env.MONGOCACHE_MAX_ENTRIES, 'MONGOCACHE_MAX_ENTRIES'),
    maxMemoryMb: parsePositiveInt(env.MONGOCACHE_MAX_MEMORY_MB, 'MONGOCACHE_MAX_MEMORY_MB'),
    changeStreams: parseBool(env.MONGOCACHE_CHANGE_STREAMS, 'MONGOCACHE_CHANGE_STREAMS'),
    metrics: parseBool(env.MONGOCACHE_METRICS, 'MONGOCACHE_METRICS'),
  };

  // Remove undefined keys from env layer so they don't override defaults
  for (const key of Object.keys(fromEnv)) {
    if (fromEnv[key] === undefined) delete fromEnv[key];
  }

  // Validate code-level options
  if (codeOptions !== null && typeof codeOptions !== 'object') {
    throw new Error('mongocache: cache option must be an object');
  }

  const merged = Object.assign({}, DEFAULTS, fromEnv, codeOptions);

  // Final validation
  if (typeof merged.enabled !== 'boolean') {
    throw new Error('mongocache: enabled must be a boolean');
  }
  if (!Number.isInteger(merged.defaultTtlMs) || merged.defaultTtlMs <= 0) {
    throw new Error('mongocache: defaultTtlMs must be a positive integer');
  }
  if (!Number.isInteger(merged.maxEntries) || merged.maxEntries <= 0) {
    throw new Error('mongocache: maxEntries must be a positive integer');
  }
  if (!Number.isInteger(merged.maxMemoryMb) || merged.maxMemoryMb <= 0) {
    throw new Error('mongocache: maxMemoryMb must be a positive integer');
  }
  if (typeof merged.changeStreams !== 'boolean') {
    throw new Error('mongocache: changeStreams must be a boolean');
  }
  if (typeof merged.metrics !== 'boolean') {
    throw new Error('mongocache: metrics must be a boolean');
  }

  return merged;
}

module.exports = { resolveConfig, DEFAULTS };
