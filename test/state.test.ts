import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { normalizePersistedState, emptyState, STATE_VERSION } from '../src/state.ts';
import { interleave } from '../src/hlc.ts';

const T0 = 1_700_000_000_000;
const policy = { logicalBits: 4, maxRemoteLeadMs: 100 };

function record(seq: number, physical: number, logical: number, kind: 'local' | 'receive' = 'local') {
  return {
    seq,
    kind,
    timestamp: { physical, logical },
    interleaved: interleave({ physical, logical }, policy.logicalBits).toString(),
    wallAtEnqueue: physical,
    wallAtIssue: physical,
    remote: kind === 'receive' ? { physical: physical - 1, logical: 0 } : null,
    overflowWait: null,
    committedAt: physical,
  };
}

describe('state normalization', () => {
  it('accepts an empty store as an empty clock', () => {
    assert.deepEqual(normalizePersistedState(emptyState(), policy).clock, null);
  });

  it('raises the clock to the journal head so restart cannot go backwards', () => {
    const state = normalizePersistedState(
      {
        version: STATE_VERSION,
        clock: { physical: T0, logical: 0 }, // stale clock
        nextSeq: 1,
        records: [record(0, T0, 0), record(1, T0 + 5, 2)],
      },
      policy,
    );
    assert.deepEqual(state.clock, { physical: T0 + 5, logical: 2 });
    assert.equal(state.nextSeq, 2);
  });

  it('derives nextSeq from the journal even when the stored value is wrong', () => {
    const state = normalizePersistedState(
      {
        version: STATE_VERSION,
        clock: null,
        nextSeq: 0,
        records: [record(0, T0, 0), record(1, T0, 1), record(2, T0 + 1, 0)],
      },
      policy,
    );
    assert.equal(state.nextSeq, 3);
  });

  it('rejects a non-increasing journal', () => {
    assert.throws(
      () =>
        normalizePersistedState(
          {
            version: STATE_VERSION,
            clock: null,
            nextSeq: 0,
            records: [record(0, T0, 2), record(1, T0, 1)],
          },
          policy,
        ),
      /corrupted|not strictly greater/,
    );
  });

  it('rejects a timestamp that does not fit the bit width', () => {
    assert.throws(
      () =>
        normalizePersistedState(
          {
            version: STATE_VERSION,
            clock: null,
            nextSeq: 0,
            records: [record(0, T0, 16)],
          },
          policy,
        ),
      /logical/,
    );
  });

  it('rejects an unsupported version and malformed records', () => {
    assert.throws(
      () => normalizePersistedState({ version: 2, clock: null, nextSeq: 0, records: [] }, policy),
      /unsupported/,
    );
    assert.throws(
      () => normalizePersistedState({ version: 1, clock: null, nextSeq: 0, records: [{}] }, policy),
      /seq/,
    );
  });

  it('rejects a receive record whose remote is missing', () => {
    const base = record(0, T0, 0, 'receive');
    assert.throws(
      () =>
        normalizePersistedState(
          { version: STATE_VERSION, clock: null, nextSeq: 0, records: [{ ...base, remote: null }] },
          policy,
        ),
      /remote timestamp/,
    );
  });

  it('rejects a mismatched interleaved encoding', () => {
    assert.throws(
      () =>
        normalizePersistedState(
          {
            version: STATE_VERSION,
            clock: null,
            nextSeq: 0,
            records: [{ ...record(0, T0, 0), interleaved: '999' }],
          },
          policy,
        ),
      /interleaved/,
    );
  });
});
