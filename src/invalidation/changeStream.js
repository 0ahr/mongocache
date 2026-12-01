'use strict';

/**
 * src/invalidation/changeStream.js
 *
 * Change-stream invalidation for multi-process / multi-writer deployments.
 *
 * Listens to MongoDB oplog changes for the database and evicts affected collection
 * entries when external writes occur.
 */

const { evictOnWrite } = require('./write');

const MUTATING_OPS = new Set([
  'insert',
  'update',
  'replace',
  'delete',
  'drop',
  'rename',
  'dropDatabase',
  'invalidate',
]);

class ChangeStreamInvalidator {
  /**
   * @param {object} opts
   * @param {Db}          opts.db
   * @param {Store}       opts.store
   * @param {Generations} opts.generations
   * @param {Metrics|null} opts.metrics
   * @param {string}      opts.dbName
   */
  constructor({ db, store, generations, metrics, dbName }) {
    this._db = db;
    this._store = store;
    this._generations = generations;
    this._metrics = metrics;
    this._dbName = dbName;
    this._stream = null;
    this._resumeToken = null;
    this._reconnectTimer = null;
    this._running = false;
  }

  async start() {
    if (this._running) return;
    this._running = true;
    await this._open();
  }

  async stop() {
    this._running = false;

    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }

    if (this._stream) {
      try {
        await this._stream.close();
      } catch {
        // ignore close errors
      }
      this._stream = null;
    }
  }

  // ── private ───────────────────────────────────────────────────────────────

  async _open() {
    const options = this._resumeToken ? { resumeAfter: this._resumeToken } : {};

    try {
      this._stream = this._db.watch([], options);
      this._stream.on('change', (event) => this._handleEvent(event));
      this._stream.on('error', (err) => this._handleError(err));
    } catch (err) {
      this._handleError(err);
    }
  }

  _handleEvent(event) {
    if (event._id) {
      this._resumeToken = event._id;
    }

    if (!MUTATING_OPS.has(event.operationType)) return;

    if (event.operationType === 'dropDatabase' || event.operationType === 'invalidate') {
      this._store.evictDatabase(this._dbName, 'write');
      if (this._generations && typeof this._generations.incrementDatabase === 'function') {
        this._generations.incrementDatabase(this._dbName);
      }
      return;
    }

    const ns = event.ns;
    if (!ns || !ns.coll) return;

    const collectionKey = `${ns.db}.${ns.coll}`;
    evictOnWrite(this._store, this._generations, collectionKey, this._metrics);
  }

  _handleError(err) {
    console.error('[mongocache] change stream error:', err && err.message);

    if (!this._running) return;

    // Evict this database on reconnect to guarantee consistency
    this._resumeToken = null;
    this._store.evictDatabase(this._dbName, 'write');
    if (this._generations && typeof this._generations.incrementDatabase === 'function') {
      this._generations.incrementDatabase(this._dbName);
    }

    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
    }

    const delay = 2_000;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._running) {
        this._open().catch(() => {});
      }
    }, delay);
  }
}

module.exports = { ChangeStreamInvalidator };
