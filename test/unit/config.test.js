'use strict';

/**
 * test/unit/config.test.js
 *
 * Tests for configuration loading and validation.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { resolveConfig, DEFAULTS } = require('../../src/engine');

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
    delete process.env.MONGOCACHE_MAX_MEMORY_MB;
    delete process.env.MONGOCACHE_COMPRESSION;
    delete process.env.MONGOCACHE_COMPRESS_MIN_BYTES;
    delete process.env.MONGOCACHE_STORAGE;
    delete process.env.MONGOCACHE_MAX_DISK_MB;
    delete process.env.MONGOCACHE_CHANGE_STREAMS;
    delete process.env.MONGOCACHE_METRICS;

    const cfg = resolveConfig();
    assert.equal(cfg.enabled, DEFAULTS.enabled);
    assert.equal(cfg.defaultTtlMs, DEFAULTS.defaultTtlMs);
    assert.equal(cfg.maxMemoryMb, DEFAULTS.maxMemoryMb);
    assert.equal(cfg.compression, 'none');
    assert.equal(cfg.storage, 'memory');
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

  it('reads integer and enum env vars', () => {
    process.env.MONGOCACHE_DEFAULT_TTL_MS = '5000';
    process.env.MONGOCACHE_MAX_MEMORY_MB = '64';
    process.env.MONGOCACHE_COMPRESSION = 'lz4';
    process.env.MONGOCACHE_STORAGE = 'hybrid';
    process.env.MONGOCACHE_MAX_DISK_MB = '512';
    const cfg = resolveConfig();
    assert.equal(cfg.defaultTtlMs, 5000);
    assert.equal(cfg.maxMemoryMb, 64);
    assert.equal(cfg.compression, 'lz4');
    assert.equal(cfg.storage, 'hybrid');
    assert.equal(cfg.maxDiskMb, 512);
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

  it('throws on invalid storage or compression option', () => {
    assert.throws(() => resolveConfig({ compression: 'gzip' }), /compression must be/);
    assert.throws(() => resolveConfig({ storage: 's3' }), /storage must be/);
  });

  it('throws on negative TTL or invalid maxMemoryMb', () => {
    assert.throws(() => resolveConfig({ defaultTtlMs: -1 }), /positive integer/);
    assert.throws(() => resolveConfig({ maxMemoryMb: 0 }), /positive integer/);
    // maxMemoryMb: 0 is allowed in disk-only mode
    assert.equal(resolveConfig({ storage: 'disk', maxMemoryMb: 0 }).maxMemoryMb, 0);
  });
});
