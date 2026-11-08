'use strict';

/**
 * invalidation/changeStream.js
 *
 * Optional change-stream–based invalidation for multi-writer scenarios.
 *
 * When enabled (`MONGOCACHE_CHANGE_STREAMS=true`), mongocache opens a change
 * stream on the MongoDB database and evicts the affected collection cache
 * whenever an insert/update/replace/delete/drop/rename event arrives.
 *
 * Requirements:
 *   - Requires a replica set (or Atlas).  A single-node replica set works for
 *     development: `mongod --replSet rs0`.
 *   - Events arrive with a millisecond-to-second delay.  There is a brief
 *     window where stale cached data may be served.
 *
 * Resume tokens:
 *   The last resume token is kept in memory.  If the stream drops it
 *   reconnects and evicts everything for the database to be safe.
 *
 * Usage:
 *   const cs = new ChangeStreamInvalidator({ db, store, generations, metrics });
 *   await cs.start();
 *   // …
 *   await cs.stop();
 */

const { evictOnWrite } = require('./write');

/** Change-stream event operation types that mutate data. */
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
   * @param {Db}          opts.db          - driver Db instance (the real one)
   * @param {Store}       opts.store
   * @param {Generations} opts.generations
   * @param {Metrics|null} opts.metrics
   * @param {string}      opts.dbName      - database name for keying
   */
  constructor({ db, store, generations, metrics, dbName }) {
    this._db = db;
    this._store = store;
    this._generations = generations;
    this._metrics = metrics;
    this._dbName = dbName;
    this._stream = null;
    this._resumeToken = null;
    this._running = false;
  }

  /**
   * Opens the change stream and begins listening.
   * Safe to call multiple times (idempotent).
   */
  async start() {
    if (this._running) return;
    this._running = true;
    await this._open();
  }

  /**
   * Closes the change stream.
   */
  async stop() {
    this._running = false;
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
    const options = this._resumeToken
      ? { resumeAfter: this._resumeToken }
      : {};

    try {
      this._stream = this._db.watch([], options);
      this._stream.on('change', (event) => this._handleEvent(event));
      this._stream.on('error', (err) => this._handleError(err));
    } catch (err) {
      this._handleError(err);
    }
  }

  _handleEvent(event) {
    if (event._id) this._resumeToken = event._id;

    if (!MUTATING_OPS.has(event.operationType)) return;

    if (event.operationType === 'dropDatabase' || event.operationType === 'invalidate') {
      // Evict everything we have for this database
      this._store.clear();
      this._generations.clear();
      return;
    }

    const ns = event.ns;
    if (!ns) return;

    const collectionKey = `${ns.db}.${ns.coll}`;
    evictOnWrite(this._store, this._generations, collectionKey, this._metrics);
  }

  _handleError(err) {
    // Log minimally (no document content to avoid leaking PII)
    console.error('[mongocache] change stream error:', err && err.message);

    if (!this._running) return;

    // Evict everything on reconnect to be safe
    this._resumeToken = null;
    this._store.clear();
    this._generations.clear();

    // Reconnect with exponential backoff
    const delay = 2_000;
    setTimeout(() => {
      if (this._running) this._open().catch(() => {});
    }, delay);
  }
}

module.exports = { ChangeStreamInvalidator };
