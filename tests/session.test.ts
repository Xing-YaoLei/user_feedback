import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryLogAdapter } from '../src/adapters/in-memory.ts';
import { LongPollReader } from '../src/reader.ts';
import type { SessionReadRequest } from '../src/types.ts';
import { flush, makeReader, valuesOf } from './helpers.ts';

function request(overrides: Partial<SessionReadRequest> = {}): SessionReadRequest {
  return {
    partitions: ['a', 'b'],
    minBytes: 100,
    maxBytes: 10,
    maxRecords: 100,
    waitMs: 0,
    ...overrides,
  };
}

test('a response that only fits some partitions replays after reconnect despite new data', async () => {
  const { adapter, reader } = makeReader();
  adapter.appendBatch([
    { partition: 'a', value: 'a0', bytes: 8 },
    { partition: 'b', value: 'b0', bytes: 8 },
  ]);
  const session = reader.session();
  const resend = request();

  const first = await session.read(resend);
  assert.equal(first.status, 'deadline');
  assert.equal(first.recordCount, 1);
  // The 10-byte cap fits one 8-byte record only, so `b` stays unread.
  assert.deepEqual(valuesOf(first, 'a'), ['a0']);
  assert.deepEqual(valuesOf(first, 'b'), []);
  assert.deepEqual(first.nextOffsets, { a: 1, b: 0 });
  assert.equal(first.generation, 1);
  const revision = first.revision;
  const beforeAck = session.positions;
  assert.deepEqual(beforeAck, { a: 0, b: 0 });

  // The connection drops after the response was written. New records land in
  // both partitions, then the consumer resends the identical request.
  adapter.appendBatch([
    { partition: 'a', value: 'a1', bytes: 8 },
    { partition: 'b', value: 'b1', bytes: 8 },
  ]);
  assert.ok((adapter.snapshotRevision() as number) > (revision as number));

  const retry = await session.read(resend);
  assert.equal(retry.status, first.status);
  assert.equal(retry.revision, revision, 'the retry is pinned to the original revision');
  assert.deepEqual(valuesOf(retry, 'a'), ['a0']);
  assert.deepEqual(valuesOf(retry, 'b'), []);
  assert.deepEqual(retry.nextOffsets, first.nextOffsets);
  assert.equal(retry.generation, first.generation);
  // Nothing is committed by delivery or by the retry.
  assert.deepEqual(session.positions, beforeAck);

  // Acknowledging advances only `a`, the partition this response returned.
  const ack = session.ack(first);
  assert.equal(ack.committed, true);
  assert.equal(ack.revision, revision);
  assert.deepEqual(ack.advanced, { a: 1 });
  assert.deepEqual(ack.positions, { a: 1, b: 0 });

  // Compare each partition's resume position before and after acknowledging.
  const afterAck = session.positions;
  assert.equal(afterAck.a, (beforeAck.a as number) + 1, 'a resumes past the acknowledged record');
  assert.equal(afterAck.b, beforeAck.b, 'b was not returned, so its position is unchanged');

  const next = await session.read(resend);
  assert.equal(next.partitions[0].partition, 'a');
  assert.equal(next.partitions[0].startOffset, 1, 'the next read starts at the committed position');
  assert.deepEqual(valuesOf(next, 'a'), ['a1']);
  assert.deepEqual(valuesOf(next, 'b'), []);
  assert.equal(next.generation, first.generation + 1);
});

test('acknowledging a generation again returns the same settlement', async () => {
  const { adapter, reader } = makeReader();
  adapter.append('a', 'a0', 8);
  const session = reader.session();
  const response = await session.read(request());

  const first = session.ack(response.generation as number);
  const second = session.ack(response);
  const third = session.ack(response.generation as number);

  assert.deepEqual(first, second);
  assert.deepEqual(second, third);
  assert.equal(first.committed, true);
  assert.deepEqual(session.positions, { a: 1, b: 0 });
});

test('a response for a partition that returned nothing does not move that partition', async () => {
  const { adapter, reader } = makeReader();
  // Only `b` holds data: round-robin skips the empty `a`.
  adapter.appendBatch([
    { partition: 'b', value: 'b0', bytes: 8 },
    { partition: 'b', value: 'b1', bytes: 8 },
  ]);
  const session = reader.session();
  const response = await session.read(request());
  assert.deepEqual(valuesOf(response, 'a'), []);
  assert.deepEqual(valuesOf(response, 'b'), ['b0']);

  const ack = session.ack(response.generation as number);
  assert.deepEqual(ack.advanced, { b: 1 });
  assert.deepEqual(ack.positions, { a: 0, b: 1 });
});

test('a different request supersedes the retained response and its ack is stale', async () => {
  const { adapter, reader } = makeReader();
  adapter.append('a', 'a0', 8);
  const session = reader.session();

  const first = await session.read(request({ maxRecords: 5 }));
  const second = await session.read(request({ maxRecords: 6 }));
  assert.equal(second.generation, first.generation + 1);

  const stale = session.ack(first.generation as number);
  assert.equal(stale.committed, false);
  assert.equal(stale.reason, 'stale-generation');
  assert.deepEqual(stale.advanced, {});
  assert.deepEqual(session.positions, { a: 0, b: 0 });

  const current = session.ack(second.generation as number);
  assert.equal(current.committed, true);
  assert.deepEqual(current.advanced, { a: 1 });
});

test('reset keeps committed positions but invalidates earlier generations', async () => {
  const { adapter, reader } = makeReader();
  adapter.append('a', 'a0', 8);
  const session = reader.session();

  const first = await session.read(request());
  const ack = session.ack(first.generation as number);
  assert.deepEqual(ack.positions, { a: 1, b: 0 });

  session.reset();
  assert.deepEqual(session.positions, { a: 1, b: 0 }, 'reset keeps acknowledged positions');
  assert.equal(session.retained, null);

  const stale = session.ack(first.generation as number);
  assert.equal(stale.committed, false);
  assert.equal(stale.reason, 'stale-generation');
  assert.deepEqual(stale.positions, { a: 1, b: 0 });

  // The retained pack of the old generation is gone: a new read resumes from
  // the committed position rather than replaying the discarded response.
  adapter.append('a', 'a1', 8);
  const fresh = await session.read(request());
  assert.notEqual(fresh.generation, first.generation);
  assert.equal(fresh.partitions[0].startOffset, 1);
  assert.deepEqual(valuesOf(fresh, 'a'), ['a1']);
});

test('reset with explicit start offsets replaces the session positions', async () => {
  const { adapter, reader } = makeReader();
  for (let i = 0; i < 3; i += 1) adapter.append('a', `a${i}`, 8);
  const session = reader.session({ startOffsets: { a: 2, b: 0 } });
  assert.deepEqual(session.positions, { a: 2, b: 0 });

  const response = await session.read(request());
  assert.equal(response.partitions[0].startOffset, 2);
  assert.deepEqual(valuesOf(response, 'a'), ['a2']);

  session.reset({ startOffsets: { a: 1, b: 0 } });
  assert.deepEqual(session.positions, { a: 1, b: 0 });
  assert.equal(session.ack(response.generation as number).reason, 'stale-generation');
});

test('a cancelled session read takes no generation and leaves the retained response intact', async () => {
  const { adapter, reader } = makeReader();
  const session = reader.session();

  const response = await session.read(request());
  assert.equal(response.generation, 1);
  assert.equal(session.pendingGeneration, 1);

  const controller = new AbortController();
  const cancelled = session.read(
    request({ partitions: ['b'], minBytes: 5, waitMs: 500, signal: controller.signal }),
  );
  await flush();
  controller.abort();
  const cancelledResult = await cancelled;
  assert.equal(cancelledResult.status, 'cancelled');
  assert.equal(cancelledResult.generation, null);
  assert.equal(cancelledResult.revision, null);

  // The generation counter did not move and the earlier pack is still retained.
  assert.equal(session.generation, 1);
  assert.equal(session.pendingGeneration, 1);
  const retry = await session.read(request());
  assert.equal(retry.generation, 1);
  assert.equal(retry.revision, response.revision);
});

test('session reads keep the long-poll wake rules and byte caps', async () => {
  const { adapter, reader } = makeReader();
  const session = reader.session();

  const pending = session.read({
    partitions: ['a', 'b'],
    minBytes: 16,
    maxBytes: 16,
    maxRecords: 100,
    waitMs: 500,
  });
  await flush();
  assert.equal(adapter.subscriberCount, 1);
  assert.equal(reader.pendingReads, 1);

  // A single 8-byte append is below the minimum: the read stays parked.
  adapter.append('a', 'a0', 8);
  await flush();
  assert.equal(adapter.subscriberCount, 1);

  // The batch reaches 16 bytes and every record fits the byte cap exactly.
  adapter.append('b', 'b0', 8);
  const response = await pending;
  assert.equal(response.status, 'min-bytes');
  assert.equal(response.bytes, 16);
  assert.deepEqual(valuesOf(response, 'a'), ['a0']);
  assert.deepEqual(valuesOf(response, 'b'), ['b0']);
  assert.equal(response.revision, adapter.snapshotRevision());
  assert.equal(adapter.subscriberCount, 0);

  // Acknowledging advances both partitions to the end of the response.
  const ack = session.ack(response);
  assert.deepEqual(ack.advanced, { a: 1, b: 1 });
  assert.deepEqual(ack.positions, { a: 1, b: 1 });
});

test('a concurrent resend joins the in-flight read instead of opening a generation', async () => {
  const { adapter, reader } = makeReader();
  const session = reader.session();

  const first = session.read(request({ minBytes: 8, maxBytes: 8, maxRecords: 10, waitMs: 500 }));
  await flush();
  const resend = session.read(request({ minBytes: 8, maxBytes: 8, maxRecords: 10, waitMs: 500 }));
  await flush();
  // Only one read parked: the resend joined the first attempt.
  assert.equal(reader.pendingReads, 1);

  adapter.append('a', 'a0', 8);
  const [one, two] = await Promise.all([first, resend]);
  assert.equal(one.generation, 1);
  assert.equal(two.generation, 1);
  assert.equal(two.revision, one.revision);
  assert.deepEqual(valuesOf(two, 'a'), ['a0']);
  assert.equal(adapter.subscriberCount, 0);
});

test('session read validation is synchronous, like the base reader', async () => {
  const { reader } = makeReader();
  const session = reader.session();
  assert.throws(
    () =>
      session.read({
        partitions: ['a', 'a'],
        minBytes: 0,
        maxBytes: 1,
        maxRecords: 1,
        waitMs: 0,
      }),
    /duplicate partition/,
  );
  assert.throws(
    () =>
      session.read({
        partitions: ['a'],
        minBytes: -1,
        maxBytes: 1,
        maxRecords: 1,
        waitMs: 0,
      }),
    /minBytes/,
  );
});

test('positions name every requested partition from the first read', async () => {
  const { adapter, reader } = makeReader();
  adapter.append('a', 'a0', 8);
  const session = reader.session();
  assert.deepEqual(session.positions, {});

  const response = await session.read(request());
  assert.deepEqual(session.positions, { a: 0, b: 0 });
  assert.equal(response.partitions[0].startOffset, 0);
});

test('a resend with a different wait or signal still replays the retained pack', async () => {
  const { adapter, reader } = makeReader();
  adapter.append('a', 'a0', 8);
  const session = reader.session();

  const first = await session.read(request({ waitMs: 50 }));
  adapter.append('a', 'a1', 8);

  const controller = new AbortController();
  const retry = await session.read(request({ waitMs: 5000, signal: controller.signal }));
  assert.equal(retry.generation, first.generation);
  assert.equal(retry.revision, first.revision);
  assert.deepEqual(valuesOf(retry, 'a'), ['a0']);
  // No subscription was opened for a cache hit.
  assert.equal(reader.activeSubscriptions, 0);
});

test('a repeated ack stays idempotent even after a newer generation is read', async () => {
  const { adapter, reader } = makeReader();
  adapter.append('a', 'a0', 8);
  adapter.append('a', 'a1', 8);
  const session = reader.session();

  const first = await session.read(request());
  const firstAck = session.ack(first.generation as number);
  assert.deepEqual(firstAck.positions, { a: 1, b: 0 });

  const second = await session.read(request());
  assert.equal(second.generation, first.generation + 1);
  assert.deepEqual(valuesOf(second, 'a'), ['a1']);

  // Replaying the old acknowledgement reports the settlement it committed and
  // must not roll the positions back or forward.
  const replay = session.ack(first.generation as number);
  assert.deepEqual(replay, firstAck);
  assert.deepEqual(session.positions, { a: 1, b: 0 });

  const secondAck = session.ack(second.generation as number);
  assert.deepEqual(secondAck.positions, { a: 2, b: 0 });
});

test('ack rejects a missing generation and reset rejects invalid offsets', async () => {
  const { reader } = makeReader();
  const session = reader.session();
  assert.throws(() => session.ack({ generation: null } as never), /generation/);
  assert.throws(() => session.reset({ startOffsets: { a: -1 } }), /startOffsets\[a\]/);
  assert.throws(() => reader.session({ startOffsets: { a: 1.5 } }), /startOffsets\[a\]/);
});
