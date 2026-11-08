'use strict';

/**
 * db.js
 *
 * CachedDb wraps the driver's Db instance and returns CachedCollection
 * instances from `collection()`. All other Db methods are passed through.
 */

const { CachedCollection } = require('./collection');

class CachedDb {
  /**
   * @param {Db}          realDb
   * @param {CacheEngine} engine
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

  // ── key override ──────────────────────────────────────────────────────────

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

  // ── pass-through Db methods ───────────────────────────────────────────────

  command(...args) { return this._real.command(...args); }
  stats(...args) { return this._real.stats(...args); }
  listCollections(...args) { return this._real.listCollections(...args); }
  createCollection(...args) { return this._real.createCollection(...args); }
  dropCollection(...args) { return this._real.dropCollection(...args); }
  dropDatabase(...args) { return this._real.dropDatabase(...args); }
  renameCollection(...args) { return this._real.renameCollection(...args); }
  watch(...args) { return this._real.watch(...args); }
  admin() { return this._real.admin(); }
}

module.exports = { CachedDb };
