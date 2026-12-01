'use strict';

/**
 * src/db.js
 *
 * CachedDb wraps MongoDB's Db instance.
 *
 * Provides CachedCollection instances via collection() and ensures that
 * database-level mutating operations (dropCollection, renameCollection, dropDatabase)
 * invalidate the corresponding collection cache entries.
 */

const { CachedCollection } = require('./collection');
const { evictOnWrite } = require('./invalidation/write');

class CachedDb {
  /**
   * @param {Db}          realDb
   * @param {object}      engine - { store, inflight, generations, config, metrics }
   * @param {string|null} clientScope
   */
  constructor(realDb, engine, clientScope = null) {
    this._real = realDb;
    this._engine = engine;
    this._clientScope = clientScope;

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

  // ── property forwards ─────────────────────────────────────────────────────

  get databaseName() { return this._real.databaseName; }
  get namespace() { return this._real.namespace; }
  get readConcern() { return this._real.readConcern; }
  get writeConcern() { return this._real.writeConcern; }
  get readPreference() { return this._real.readPreference; }
  get bsonOptions() { return this._real.bsonOptions; }

  // ── collection factory ────────────────────────────────────────────────────

  /**
   * Returns a CachedCollection wrapper.
   *
   * @param {string} name
   * @param {object} [options]
   * @returns {CachedCollection}
   */
  collection(name, options) {
    const realCollection = this._real.collection(name, options);
    return new CachedCollection(realCollection, this._real.databaseName, this._engine, this._clientScope);
  }

  // ── mutating Db operations with cache invalidation ────────────────────────

  async dropCollection(name, options) {
    const result = await this._real.dropCollection(name, options);
    if (this._engine) {
      const collKey = `${this.databaseName}.${name}`;
      evictOnWrite(this._engine.store, this._engine.generations, collKey, this._engine.metrics);
    }
    return result;
  }

  async renameCollection(from, to, options) {
    const result = await this._real.renameCollection(from, to, options);
    if (this._engine) {
      const fromKey = `${this.databaseName}.${from}`;
      const toKey = `${this.databaseName}.${to}`;
      evictOnWrite(this._engine.store, this._engine.generations, fromKey, this._engine.metrics);
      evictOnWrite(this._engine.store, this._engine.generations, toKey, this._engine.metrics);
    }
    return result;
  }

  async dropDatabase(options) {
    const result = await this._real.dropDatabase(options);
    if (this._engine) {
      this._engine.store.evictDatabase(this.databaseName, 'write');
      if (this._engine.generations && typeof this._engine.generations.incrementDatabase === 'function') {
        this._engine.generations.incrementDatabase(this.databaseName);
      }
    }
    return result;
  }

  // ── pass-through methods ──────────────────────────────────────────────────

  command(...args) { return this._real.command(...args); }
  stats(...args) { return this._real.stats(...args); }
  listCollections(...args) { return this._real.listCollections(...args); }
  createCollection(...args) { return this._real.createCollection(...args); }
  watch(...args) { return this._real.watch(...args); }
  admin() { return this._real.admin(); }
}

module.exports = { CachedDb };
