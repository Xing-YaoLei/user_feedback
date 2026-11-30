import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  advanceLocal,
  advanceReceive,
  compareTimestamps,
  deinterleave,
  interleave,
  LogicalOverflowError,
  logicalCapacityFor,
  maxLogicalFor,
  validatePolicy,
  assertTimestamp,
  type Timestamp,
} from '../src/hlc.ts';

function ts(physical: number, logical: number): Timestamp {
  return { physical, logical };
}

describe('policy validation', () => {
  it('accepts a small bit width and rejects nonsense', () => {
    assert.deepEqual(validatePolicy({ logicalBits: 2, maxRemoteLeadMs: 50 }), {
      logicalBits: 2,
      maxRemoteLeadMs: 50,
    });
    for (const bits of [0, -1, 1.5, 54, Number.NaN]) {
      assert.throws(() => validatePolicy({ logicalBits: bits, maxRemoteLeadMs: 0 }), RangeError);
    }
    for (const lead of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => validatePolicy({ logicalBits: 2, maxRemoteLeadMs: lead }), RangeError);
    }
  });

  it('derives capacity from the bit width', () => {
    assert.equal(logicalCapacityFor(2), 4);
    assert.equal(maxLogicalFor(2), 3);
    assert.equal(logicalCapacityFor(1), 2);
    assert.throws(() => logicalCapacityFor(53.5), RangeError);
  });

  it('normalizes a timestamp to a fresh immutable copy', () => {
    const input = ts(100, 2);
    const checked = assertTimestamp(input, 2);
    assert.deepEqual(checked, ts(100, 2));
    assert.notEqual(checked, input);
    assert.throws(() => assertTimestamp(ts(100, 4), 2), /logical/);
    assert.throws(() => assertTimestamp(ts(-1, 0), 2), /physical/);
    assert.throws(() => assertTimestamp({ physical: 1.5, logical: 0 }, 2), /physical/);
  });
});

describe('ordering and encoding', () => {
  it('orders physical before logical', () => {
    assert.equal(compareTimestamps(ts(1, 3), ts(2, 0)), -1);
    assert.equal(compareTimestamps(ts(2, 0), ts(1, 3)), 1);
    assert.equal(compareTimestamps(ts(2, 1), ts(2, 1)), 0);
    assert.equal(compareTimestamps(ts(2, 2), ts(2, 1)), 1);
  });

  it('round-trips a fixed-width interleaved encoding', () => {
    const value = ts(1234, 3);
    const encoded = interleave(value, 2);
    assert.equal(encoded, (1234n << 2n) | 3n);
    assert.deepEqual(deinterleave(encoded, 2), value);
    for (const bits of [1, 2, 8, 20, 53]) {
      const sample = { physical: 1_700_000_000_000, logical: maxLogicalFor(bits) };
      assert.deepEqual(deinterleave(interleave(sample, bits), bits), sample);
    }
  });

  it('rejects malformed interleaved input', () => {
    assert.throws(() => deinterleave(-1n, 2), /non-negative/);
    assert.throws(() => deinterleave(1n << 200n, 2), /unsafe physical/);
  });
});

describe('local transition', () => {
  it('zeroes the counter only when the wall strictly exceeds the state', () => {
    assert.deepEqual(advanceLocal(ts(100, 3), 101, 4).timestamp, ts(101, 0));
    assert.deepEqual(advanceLocal(ts(100, 2), 100, 4).timestamp, ts(100, 3));
  });

  it('does not reuse the previous logical after a rollback', () => {
    assert.deepEqual(advanceLocal(ts(100, 2), 40, 4).timestamp, ts(100, 3));
  });

  it('never resets on equality even when the counter has room', () => {
    assert.deepEqual(advanceLocal(ts(100, 0), 100, 4).timestamp, ts(100, 1));
  });

  it('throws instead of wrapping when the counter is exhausted', () => {
    assert.throws(
      () => advanceLocal(ts(100, 3), 100, 2),
      (error: unknown) =>
        error instanceof LogicalOverflowError &&
        error.atPhysical === 100 &&
        error.logicalBits === 2,
    );
    assert.throws(() => advanceLocal(ts(100, 3), 99, 2), LogicalOverflowError);
    // A wall clock advance past the saturated physical resolves the overflow.
    assert.deepEqual(advanceLocal(ts(100, 3), 101, 2).timestamp, ts(101, 0));
  });
});

describe('receive transition', () => {
  it('is strictly greater than the remote value', () => {
    const state = ts(100, 1);
    const remote = ts(500, 2);
    const issued = advanceReceive(state, 100, remote, 4);
    assert.deepEqual(issued.timestamp, ts(500, 3));
    assert.equal(compareTimestamps(issued.timestamp, remote), 1);
  });

  it('takes the maximum logical counter at the chosen physical value', () => {
    assert.deepEqual(advanceReceive(ts(100, 1), 90, ts(100, 2), 4).timestamp, ts(100, 3));
    assert.deepEqual(advanceReceive(ts(100, 3), 95, ts(100, 1), 4).timestamp, ts(100, 4));
  });

  it('resets only when the wall exceeds every known physical value', () => {
    assert.deepEqual(advanceReceive(ts(100, 3), 101, ts(50, 2), 4).timestamp, ts(101, 0));
    assert.deepEqual(advanceReceive(ts(100, 3), 101, ts(101, 2), 4).timestamp, ts(101, 3));
  });

  it('adopts a slightly-ahead remote without resetting', () => {
    // Wall behind remote by 5ms: physical follows the remote, counter increments.
    assert.deepEqual(advanceReceive(ts(95, 1), 95, ts(100, 0), 4).timestamp, ts(100, 1));
  });

  it('throws at exhaustion at the remote physical value', () => {
    assert.throws(
      () => advanceReceive(ts(100, 1), 100, ts(100, 3), 2),
      (error: unknown) => error instanceof LogicalOverflowError && error.atPhysical === 100,
    );
  });

  it('resolves an exhausted remote physical only once the wall passes it', () => {
    assert.throws(
      () => advanceReceive(ts(100, 3), 104, ts(104, 3), 2),
      (error: unknown) => error instanceof LogicalOverflowError && error.atPhysical === 104,
    );
    assert.deepEqual(advanceReceive(ts(100, 3), 105, ts(104, 3), 2).timestamp, ts(105, 0));
  });

  it('never produces a value at or below the remote', () => {
    const bits = 3;
    for (let physical = 0; physical < 12; physical += 1) {
      for (let logical = 0; logical < logicalCapacityFor(bits); logical += 1) {
        const remote = ts(physical, logical);
        const state = ts(Math.max(0, physical - 2), Math.min(logical, maxLogicalFor(bits)));
        for (const wall of [0, physical - 1, physical, physical + 1]) {
          let issued;
          try {
            issued = advanceReceive(state, Math.max(0, wall), remote, bits).timestamp;
          } catch (error) {
            assert.ok(error instanceof LogicalOverflowError);
            continue;
          }
          assert.ok(compareTimestamps(issued, remote) > 0, 'must exceed remote');
          assert.ok(compareTimestamps(issued, state) > 0, 'must exceed state');
        }
      }
    }
  });
});
