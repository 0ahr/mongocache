'use strict';

/**
 * test/unit/generations.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Generations } = require('../../src/engine/generations');

describe('Generations', () => {
  it('returns 0 for unknown collection', () => {
    const g = new Generations();
    assert.equal(g.get('db.users'), 0);
  });

  it('increments correctly', () => {
    const g = new Generations();
    assert.equal(g.increment('db.users'), 1);
    assert.equal(g.increment('db.users'), 2);
    assert.equal(g.get('db.users'), 2);
  });

  it('tracks collections independently', () => {
    const g = new Generations();
    g.increment('db.users');
    g.increment('db.orders');
    g.increment('db.orders');
    assert.equal(g.get('db.users'), 1);
    assert.equal(g.get('db.orders'), 2);
  });

  it('clear resets all counters', () => {
    const g = new Generations();
    g.increment('db.users');
    g.increment('db.orders');
    g.clear();
    assert.equal(g.get('db.users'), 0);
    assert.equal(g.get('db.orders'), 0);
  });

  it('reset resets a single collection', () => {
    const g = new Generations();
    g.increment('db.users');
    g.increment('db.orders');
    g.reset('db.users');
    assert.equal(g.get('db.users'), 0);
    assert.equal(g.get('db.orders'), 1);
  });
});
