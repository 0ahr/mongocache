'use strict';

/**
 * test/unit/inflight.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { InFlight } = require('../../src/engine/inflight');

describe('InFlight - deduplication', () => {
  it('calls queryFn only once for concurrent misses', async () => {
    const inflight = new InFlight();
    let callCount = 0;

    const queryFn = async () => {
      callCount++;
      await new Promise(r => setTimeout(r, 10));
      return 'result';
    };

    const [r1, r2, r3] = await Promise.all([
      inflight.dedupe('key', queryFn, null),
      inflight.dedupe('key', queryFn, null),
      inflight.dedupe('key', queryFn, null),
    ]);

    assert.equal(callCount, 1, 'queryFn should be called exactly once');
    assert.equal(r1, 'result');
    assert.equal(r2, 'result');
    assert.equal(r3, 'result');
  });

  it('removes in-flight entry after completion', async () => {
    const inflight = new InFlight();
    await inflight.dedupe('key', async () => 42, null);
    assert.equal(inflight.has('key'), false);
    assert.equal(inflight.size, 0);
  });

  it('propagates errors to all waiters', async () => {
    const inflight = new InFlight();
    const error = new Error('DB down');

    const queryFn = async () => {
      await new Promise(r => setTimeout(r, 5));
      throw error;
    };

    const results = await Promise.allSettled([
      inflight.dedupe('key', queryFn, null),
      inflight.dedupe('key', queryFn, null),
    ]);

    for (const r of results) {
      assert.equal(r.status, 'rejected');
      assert.equal(r.reason.message, 'DB down');
    }
  });

  it('removes in-flight entry on error so the next request retries', async () => {
    const inflight = new InFlight();
    let calls = 0;

    const failFn = async () => { calls++; throw new Error('oops'); };
    const okFn = async () => { calls++; return 'ok'; };

    try { await inflight.dedupe('key', failFn, null); } catch {}
    assert.equal(inflight.has('key'), false, 'should be cleaned up after error');

    const result = await inflight.dedupe('key', okFn, null);
    assert.equal(result, 'ok');
    assert.equal(calls, 2, 'second call should re-run queryFn');
  });

  it('allows different keys to run independently', async () => {
    const inflight = new InFlight();
    let aCount = 0, bCount = 0;

    await Promise.all([
      inflight.dedupe('a', async () => { aCount++; return 'a'; }, null),
      inflight.dedupe('b', async () => { bCount++; return 'b'; }, null),
    ]);

    assert.equal(aCount, 1);
    assert.equal(bCount, 1);
  });
});
