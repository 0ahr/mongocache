'use strict';

/**
 * client.js
 *
 * CachedMongoClient wraps the driver's MongoClient.
 *
 * The constructor accepts the same arguments as the driver plus an extra
 * `cache` option (which is stripped before passing to the driver).
 *
 * On connection it builds the cache engine (Store + InFlight + Generations +
 * Metrics) and optionally starts the change-stream invalidator.
 *
 * API surface that callers rely on:
 *   connect()     – connect to MongoDB and initialize the engine
 *   db(name)      – returns a CachedDb
 *   close()       – close connection and clean up
 *   cacheStats()  – returns a snapshot of cache metrics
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
   * @param {object} options - driver options + optional `cache` key
   */
  constructor(url, options = {}) {
    const { cache: cacheOptions, ...driverOptions } = options;
    this._config = resolveConfig(cacheOptions);
    this._driverOptions = driverOptions;
    this._url = url;

    // The real driver client
    this._real = new DriverMongoClient(url, driverOptions);

    // Engine components (initialized in connect())
    this._metrics = null;
    this._store = null;
    this._inflight = null;
    this._generations = null;
    this._engine = null;
    this._changeStreamInvalidators = new Map(); // dbName → ChangeStreamInvalidator

    // Expose the driver client for edge cases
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

  // ── lifecycle ─────────────────────────────────────────────────────────────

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
    // Stop change streams
    for (const cs of this._changeStreamInvalidators.values()) {
      await cs.stop();
    }
    this._changeStreamInvalidators.clear();

    return this._real.close(force);
  }

  // ── db ────────────────────────────────────────────────────────────────────

  /**
   * Returns a CachedDb for the given database name.
   *
   * Also starts a change-stream invalidator for this database if configured.
   *
   * @param {string} dbName
   * @param {object} [options]
   * @returns {CachedDb}
   */
  db(dbName, options) {
    const realDb = this._real.db(dbName, options);

    if (!this._engine) this._initEngine(); // safety: in case connect() was not awaited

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

  // ── metrics ───────────────────────────────────────────────────────────────

  /**
   * Returns a snapshot of cache metrics.
   *
   * @returns {object}
   */
  cacheStats() {
    if (!this._metrics) return { enabled: false };
    return this._metrics.snapshot({
      entryCount: this._store.entryCount,
      estimatedMemoryBytes: this._store.estimatedMemoryBytes,
    });
  }

  /**
   * Resets all cache metrics counters.
   */
  resetCacheStats() {
    if (this._metrics) this._metrics.reset();
  }

  /**
   * Clears all cache entries immediately (useful for testing).
   */
  clearCache() {
    if (this._store) this._store.clear();
    if (this._generations) this._generations.clear();
  }

  // ── private ───────────────────────────────────────────────────────────────

  _initEngine() {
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
