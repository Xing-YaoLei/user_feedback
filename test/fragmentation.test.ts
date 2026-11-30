import test from 'node:test';
import assert from 'node:assert/strict';
import { ManualClock } from '../src/clock.ts';
import { InMemoryNetwork } from '../src/network.ts';
import { MulticastSource } from '../src/source.ts';
import type { SourceOptions } from '../src/source.ts';
import { MulticastReceiver } from '../src/receiver.ts';
import type { ReceiverOptions, ResyncRequest } from '../src/receiver.ts';
import { seededRandom } from '../src/random.ts';
import type { FragmentPacket, NackPacket } from '../src/types.ts';

function setup(
  receiverOptions: Partial<ReceiverOptions> = {},
  sourceOptions: Partial<SourceOptions> = {},
) {
  const clock = new ManualClock();
  const random = seededRandom(7);
  const network = new InMemoryNetwork({ clock, random });
  const source = new MulticastSource({
    sourceId: 's',
    network,
    clock,
    random,
    repairWindowSize: 8,
    announceIntervalMs: 50,
    maxPayloadBytes: 4,
    ...sourceOptions,
  });
  const delivered: { seq: number; payload: unknown }[] = [];
  const resyncs: ResyncRequest[] = [];
  const receiver = new MulticastReceiver({
    sourceId: 's',
    receiverId: 'r',
    network,
    clock,
    random: seededRandom(99),
    initialNackDelayMs: 10,
    initialJitterMs: 0,
    repairWaitMs: 100,
    backoffBaseMs: 10,
    backoffMaxMs: 40,
    peerSuppressMs: 80,
    onPayload: (seq, payload) => delivered.push({ seq, payload }),
    onResyncRequired: (request) => resyncs.push(request),
    ...receiverOptions,
  });
  const nacks: NackPacket[] = [];
  network.subscribe('probe', (packet) => {
    if (packet.kind === 'nack') nacks.push(packet);
  });
  return { clock, network, source, receiver, delivered, resyncs, nacks };
}

test('dropped middle fragment is repaired by fragment, a retransmitted first fragment costs no memory, and order is kept', () => {
  const { clock, network, source, receiver, delivered, nacks } = setup();
  const original = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  // Lose the middle fragment's original send; the first fragment is
  // retransmitted and arrives twice.
  network.when(
    (_from, to, packet) =>
      to === 'r' &&
      packet.kind === 'fragment' &&
      packet.seq === 1 &&
      packet.fragIndex === 1 &&
      !packet.repair,
    { drop: 1 },
  );
  network.when(
    (_from, to, packet) =>
      to === 'r' &&
      packet.kind === 'fragment' &&
      packet.seq === 1 &&
      packet.fragIndex === 0 &&
      !packet.repair,
    { duplicate: 1 },
  );

  source.publish(original); // seq 1: three fragments
  source.publish('small'); // seq 2: arrives long before the repair
  clock.advance(5);

  // The small message arrived first but must wait behind the incomplete one.
  assert.deepEqual(delivered, []);
  assert.equal(receiver.stats.buffered, 1);
  assert.equal(receiver.stats.partialMessages, 1);
  // Two distinct pieces held; the retransmitted first fragment added nothing.
  assert.equal(receiver.stats.partialFragments, 2);
  assert.equal(receiver.stats.duplicateFragments, 1);

  clock.advance(1000);

  // After the repair the application sees each message exactly once, in the
  // original order, with the bytes intact.
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0]!.seq, 1);
  assert.deepEqual(delivered[0]!.payload, original);
  assert.deepEqual(delivered[1]!, { seq: 2, payload: 'small' });
  assert.equal(receiver.stats.delivered, 2);
  assert.equal(receiver.stats.reassembledMessages, 1);
  assert.equal(receiver.stats.partialMessages, 0);

  // Only the missing fragment was requested — no whole-message range.
  assert.equal(nacks.length, 1);
  assert.deepEqual(nacks[0]!.ranges, []);
  assert.deepEqual(nacks[0]!.fragments, [{ seq: 1, fragIndex: 1 }]);

  // The source answered with exactly that one fragment.
  assert.equal(source.stats.repairsSent, 1);
  const repairs = network.log.filter(
    (e) => e.packet.kind === 'fragment' && e.packet.repair,
  );
  assert.equal(repairs.length, 1);
  const repair = repairs[0]!.packet as FragmentPacket;
  assert.equal(repair.seq, 1);
  assert.equal(repair.fragIndex, 1);
  assert.deepEqual(repair.data, new Uint8Array([4, 5, 6, 7]));
});

test('payloads at the limit stay whole; larger byte payloads are fragmented and reassembled', () => {
  const { clock, network, source, delivered } = setup();
  source.publish(new Uint8Array([1, 2, 3, 4])); // exactly maxPayloadBytes
  source.publish(new Uint8Array([5, 6, 7, 8, 9])); // one byte over
  clock.advance(10);

  const dataPackets = network.log.filter((e) => e.packet.kind === 'data');
  const fragments = network.log.filter(
    (e) => e.packet.kind === 'fragment' && !e.packet.repair,
  );
  assert.equal(dataPackets.length, 1);
  assert.equal(fragments.length, 2);
  assert.deepEqual(
    fragments.map((e) => (e.packet as FragmentPacket).fragIndex),
    [0, 1],
  );
  assert.ok(
    fragments.every((e) => (e.packet as FragmentPacket).fragCount === 2),
  );
  assert.equal(source.stats.fragmentsSent, 2);

  assert.deepEqual(delivered, [
    { seq: 1, payload: new Uint8Array([1, 2, 3, 4]) },
    { seq: 2, payload: new Uint8Array([5, 6, 7, 8, 9]) },
  ]);
});

test('a message exceeding the reassembly budget is reported as a resync break point', () => {
  const { clock, source, receiver, delivered, resyncs } = setup({
    maxReassemblyBytes: 6,
  });
  source.publish(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]));
  clock.advance(5);

  assert.equal(delivered.length, 0);
  assert.equal(resyncs.length, 1);
  const request = resyncs[0]!;
  assert.equal(request.reason, 'reassembly-overflow');
  assert.equal(request.nextExpected, 1);
  assert.deepEqual(request.missing, [{ start: 1, end: 1 }]);
  assert.equal(receiver.stats.reassemblyOverflows, 1);
  assert.equal(receiver.stats.partialMessages, 0);
  assert.equal(receiver.stats.awaitingResync, true);

  // Signalled once; the receiver then waits for the caller's decision.
  clock.advance(200);
  assert.equal(resyncs.length, 1);

  // The broken message itself is not a valid resume point.
  assert.throws(() => receiver.resync(1), /reassembly budget/);

  receiver.resync(2);
  assert.equal(receiver.stats.awaitingResync, false);
  source.publish('next');
  clock.advance(10);
  assert.deepEqual(delivered, [{ seq: 2, payload: 'next' }]);
});

test('fragment references per NACK are capped and the remainder is deferred, not dropped', () => {
  const { clock, network, source, receiver, delivered, nacks } = setup({
    maxNackFragments: 1,
  });
  // Lose two fragments of one message; only one ref fits per NACK.
  network.when(
    (_from, to, packet) =>
      to === 'r' &&
      packet.kind === 'fragment' &&
      packet.seq === 1 &&
      packet.fragIndex !== 0 &&
      !packet.repair,
    { drop: 1 },
  );
  source.publish(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]));
  clock.advance(1000);

  assert.ok(nacks.length >= 2, 'expected the deferred fragment request');
  assert.deepEqual(nacks[0]!.fragments, [{ seq: 1, fragIndex: 1 }]);
  assert.deepEqual(nacks[1]!.fragments, [{ seq: 1, fragIndex: 2 }]);
  assert.equal(receiver.stats.feedbackBacklogDeferred >= 1, true);
  assert.equal(receiver.stats.nackFragmentsSent, 2);
  assert.deepEqual(delivered, [
    { seq: 1, payload: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) },
  ]);
});

test('a partial message that falls out of the repair window uses the existing resync mechanism', () => {
  const { clock, network, source, receiver, delivered, resyncs } = setup(
    {},
    { repairWindowSize: 4, announceIntervalMs: 10 },
  );
  // The middle fragment is lost and its repairs never arrive.
  network.when(
    (_from, to, packet) =>
      to === 'r' && packet.kind === 'fragment' && packet.seq === 1 && packet.fragIndex === 1,
    { drop: 1 },
  );
  source.publish(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]));
  for (let i = 2; i <= 6; i++) source.publish(`p${i}`);
  clock.advance(2000);

  assert.equal(resyncs.length >= 1, true);
  const request = resyncs[0]!;
  assert.equal(request.reason, 'window-lost');
  assert.equal(request.nextExpected, 1);
  assert.deepEqual(request.missing, [{ start: 1, end: 1 }]);
  assert.equal(request.lowestAvailable, 3);

  receiver.resync(3);
  assert.equal(receiver.stats.partialMessages, 0);
  clock.advance(10);
  assert.deepEqual(
    delivered.map((d) => d.seq),
    [3, 4, 5, 6],
  );
});
