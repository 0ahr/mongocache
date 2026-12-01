'use strict';

/**
 * src/client.js
 *
 * CachedMongoClient wraps the official mongodb driver's MongoClient.
 *
 * Drop-in compatibility:
 *   - Same constructor parameters (with optional `cache` configuration block).
 *   - Static MongoClient.connect() supported.
 *   - Transparently initializes caching engine (Store, InFlight, Generations, Metrics).
 *   - Starts ChangeStreamInvalidator when changeStreams: true.
 *   - Exposes client.cacheStats(), client.resetCacheStats(), client.clearCache().
 */

const { MongoClient: DriverMongoClient } = require('mongodb');
const { resolveConfig } = require('./config');
const { Store } = require('./engine/store');
const { InFlight } = require('./engine/inflight');
const { Generations } = require('./engine/generations');
const { Metrics } = require('./metrics');
const { CachedDb } = require('./db');
const { ChangeStreamInvalidator } = require('./invalidation/changeStream');

class CachedMongoClient {
  /**
   * @param {string} url     - MongoDB connection string
   * @param {object} [options] - Driver options + optional `cache` configuration object
   */
  constructor(url, options = {}) {
    const { cache: cacheOptions, ...driverOptions } = options;
    this._config = resolveConfig(cacheOptions);
    this._driverOptions = driverOptions;
    this._url = url;

    this._real = new DriverMongoClient(url, driverOptions);

    this._metrics = null;
    this._store = null;
    this._inflight = null;
    this._generations = null;
    this._engine = null;
    this._changeStreamInvalidators = new Map(); // dbName -> ChangeStreamInvalidator

    this.driver = this._real;

    return new Proxy(this, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        const driverVal = target._real[prop];
        if (typeof driverVal === 'function') {
          return driverVal.bind(target._real);
        }
        return driverVal;
      },
    });
  }

  // ── connection lifecycle ──────────────────────────────────────────────────

  static async connect(url, options) {
    const client = new CachedMongoClient(url, options);
    return client.connect();
  }

  async connect() {
    await this._real.connect();
    this._initEngine();
    return this;
  }

  async close(force) {
    for (const cs of this._changeStreamInvalidators.values()) {
      await cs.stop();
    }
    this._changeStreamInvalidators.clear();

    return this._real.close(force);
  }

  // ── database factory ──────────────────────────────────────────────────────

  /**
   * Returns a CachedDb instance.
   *
   * @param {string} dbName
   * @param {object} [options]
   * @returns {CachedDb}
   */
  db(dbName, options) {
    const realDb = this._real.db(dbName, options);

    if (!this._engine) {
      this._initEngine();
    }

    if (this._config.changeStreams && !this._changeStreamInvalidators.has(dbName)) {
      const cs = new ChangeStreamInvalidator({
        db: realDb,
        store: this._store,
        generations: this._generations,
        metrics: this._metrics,
        dbName,
      });
      this._changeStreamInvalidators.set(dbName, cs);
      cs.start().catch((err) => {
        console.error('[mongocache] failed to start change stream for', dbName, err && err.message);
      });
    }

    return new CachedDb(realDb, this._engine, this._config.cacheScope ?? null);
  }

  // ── metrics & cache operations ────────────────────────────────────────────

  cacheStats() {
    if (!this._metrics) return { enabled: false };
    return this._metrics.snapshot({
      entryCount: this._store ? this._store.entryCount : 0,
      estimatedMemoryBytes: this._store ? this._store.estimatedMemoryBytes : 0,
    });
  }

  resetCacheStats() {
    if (this._metrics) this._metrics.reset();
  }

  clearCache() {
    if (this._store) this._store.clear();
    if (this._generations) this._generations.clear();
    if (this._inflight) this._inflight.clear();
  }

  // ── private ───────────────────────────────────────────────────────────────

  _initEngine() {
    if (this._engine) return;

    const cfg = this._config;
    this._metrics = cfg.metrics ? new Metrics() : null;
    this._store = new Store({
      maxEntries: cfg.maxEntries,
      maxMemoryBytes: cfg.maxMemoryMb * 1024 * 1024,
      metrics: this._metrics,
    });
    this._inflight = new InFlight();
    this._generations = new Generations();
    this._engine = {
      store: this._store,
      inflight: this._inflight,
      generations: this._generations,
      config: cfg,
      metrics: this._metrics,
    };
  }
}

module.exports = { CachedMongoClient };
