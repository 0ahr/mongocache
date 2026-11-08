'use strict';

/**
 * test/unit/config.test.js
 *
 * Tests for configuration loading and validation.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { resolveConfig, DEFAULTS } = require('../../src/config');

describe('config - resolveConfig', () => {
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
  });

  afterEach(() => {
    // Restore env
    for (const key of Object.keys(process.env)) {
      if (!(key in origEnv)) delete process.env[key];
    }
    Object.assign(process.env, origEnv);
  });

  it('returns defaults when no options or env vars are set', () => {
    delete process.env.MONGOCACHE_ENABLED;
    delete process.env.MONGOCACHE_DEFAULT_TTL_MS;
    delete process.env.MONGOCACHE_MAX_ENTRIES;
    delete process.env.MONGOCACHE_MAX_MEMORY_MB;
    delete process.env.MONGOCACHE_CHANGE_STREAMS;
    delete process.env.MONGOCACHE_METRICS;

    const cfg = resolveConfig();
    assert.equal(cfg.enabled, DEFAULTS.enabled);
    assert.equal(cfg.defaultTtlMs, DEFAULTS.defaultTtlMs);
    assert.equal(cfg.maxEntries, DEFAULTS.maxEntries);
    assert.equal(cfg.maxMemoryMb, DEFAULTS.maxMemoryMb);
    assert.equal(cfg.changeStreams, DEFAULTS.changeStreams);
    assert.equal(cfg.metrics, DEFAULTS.metrics);
  });

  it('reads boolean env vars', () => {
    process.env.MONGOCACHE_ENABLED = 'false';
    process.env.MONGOCACHE_CHANGE_STREAMS = 'true';
    const cfg = resolveConfig();
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.changeStreams, true);
  });

  it('reads integer env vars', () => {
    process.env.MONGOCACHE_DEFAULT_TTL_MS = '5000';
    process.env.MONGOCACHE_MAX_ENTRIES = '500';
    process.env.MONGOCACHE_MAX_MEMORY_MB = '64';
    const cfg = resolveConfig();
    assert.equal(cfg.defaultTtlMs, 5000);
    assert.equal(cfg.maxEntries, 500);
    assert.equal(cfg.maxMemoryMb, 64);
  });

  it('code-level options override env vars', () => {
    process.env.MONGOCACHE_DEFAULT_TTL_MS = '5000';
    const cfg = resolveConfig({ defaultTtlMs: 1000 });
    assert.equal(cfg.defaultTtlMs, 1000);
  });

  it('throws on invalid bool env var', () => {
    process.env.MONGOCACHE_ENABLED = 'yes';
    assert.throws(() => resolveConfig(), /invalid value for MONGOCACHE_ENABLED/);
  });

  it('throws on non-positive-integer env var', () => {
    process.env.MONGOCACHE_MAX_ENTRIES = '0';
    assert.throws(() => resolveConfig(), /positive integer/);
  });

  it('throws on negative TTL in code options', () => {
    assert.throws(() => resolveConfig({ defaultTtlMs: -1 }), /positive integer/);
  });
});
