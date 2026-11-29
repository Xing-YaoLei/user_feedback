import test from "node:test";
import assert from "node:assert/strict";

import {
  MetadataDecoder,
  MetadataEncoder,
  TwoChannelLink,
  createLinkedCodec,
  encodeBlockAckFrame,
  encodeEntryAckFrame,
  encodeEvictFrame,
  encodeInsertFrame,
  encodeRequestBlockFrame,
  parseFrame,
} from "../src/index.ts";
import { FrameBus, blockFields, referenceFields, seededRandom } from "./support/harness.ts";

/** Two identical pairs, so the encoder admits an entry on first sighting. */
const PAIR_A = [
  { key: "x-alpha", value: "aaaaaaaaaaaaaaaa" },
  { key: "x-alpha", value: "aaaaaaaaaaaaaaaa" },
];
/** A tighter pair used for the old block whose insert is stalled. */
const OLD = { key: "x-old", value: "o".repeat(20) };
const OLD_PAIR = [OLD, { ...OLD }];
/** A small pair that fits a 10-byte budget after the shrink. */
const SMALL = { key: "n", value: "0123456" };

const A_COST = "x-alpha".length + "aaaaaaaaaaaaaaaa".length;
const OLD_COST = OLD.key.length + OLD.value.length;

function parsed(encoded: { dictionaryFrames: Uint8Array[] }) {
  return encoded.dictionaryFrames.map((frame) => parseFrame(frame));
}

test("capacity shrink keeps referenced entries until their blocks are decided", () => {
  const encoder = new MetadataEncoder({ maxDictionaryBytes: 4096, maxSlots: 1 });

  const first = encoder.encode(PAIR_A);
  assert.deepEqual(
    parsed(first).map((frame) => frame.type),
    ["insert"],
  );
  assert.equal(encoder.dictionaryByteSize, A_COST);

  // Occupancy is still above the new budget, but the sole entry is held by an
  // undecided block, so nothing may be reclaimed yet.
  const immediate = encoder.setDictionaryCapacity(5);
  assert.deepEqual(immediate, []);
  assert.equal(encoder.dictionaryByteSize, A_COST);
  assert.equal(encoder.overCapacity, true);
  let status = encoder.shrinkStatus();
  assert.equal(status.withinCapacity, false);
  assert.equal(status.complete, false);
  assert.deepEqual(status.outstandingWatchedBlockIds, [first.blockId]);
  assert.equal(status.protectedBytes, A_COST);

  // New requests fall back to literals while the shrink is settling.
  const second = encoder.encode(PAIR_A);
  assert.equal(second.dictionaryFrames.length, 0);
  assert.equal(referenceFields(second.blockFrame).length, 0);
  assert.equal(second.blockByteLength, second.literalEquivalentBlockByteLength);

  // The block ack releases the entry; the encoder now owes the peer an evict.
  encoder.receiveAck(encodeEntryAckFrame({ slot: 0, generation: 1 }));
  assert.equal(encoder.dictionaryByteSize, A_COST, "entry ack alone does not release protection");
  const applied = encoder.receiveAck(
    encodeBlockAckFrame({
      blockId: first.blockId,
      outcome: "decoded",
      refs: [{ slot: 0, generation: 1 }],
    }),
  );
  assert.equal(applied.applied, true);

  const reclaim = encoder.drainReclaimFrames();
  assert.equal(reclaim.length, 1);
  assert.deepEqual(parseFrame(reclaim[0]), { type: "evict", slot: 0, generation: 1 });
  assert.equal(encoder.dictionaryByteSize, 0);

  status = encoder.shrinkStatus();
  assert.equal(status.withinCapacity, true);
  assert.equal(status.complete, true, "decided old block and empty dictionary");
  assert.equal(encoder.getMetrics().capacityReductions, 1);
});

test("abandoning the old block also lets the shrink reclaim its entry", () => {
  const encoder = new MetadataEncoder({ maxDictionaryBytes: 4096, maxSlots: 1 });
  const first = encoder.encode(PAIR_A);
  encoder.setDictionaryCapacity(5);
  assert.equal(encoder.shrinkStatus().complete, false);

  const applied = encoder.receiveAck(
    encodeBlockAckFrame({
      blockId: first.blockId,
      outcome: "abandoned",
      refs: [{ slot: 0, generation: 1 }],
    }),
  );
  assert.equal(applied.applied, true);
  assert.deepEqual(
    encoder.drainReclaimFrames().map((frame) => parseFrame(frame)),
    [{ type: "evict", slot: 0, generation: 1 }],
  );
  assert.equal(encoder.dictionaryByteSize, 0);
  assert.equal(encoder.shrinkStatus().complete, true);
});

test("reclaim evictions surface with the next encoded block", () => {
  const encoder = new MetadataEncoder({ maxDictionaryBytes: 4096, maxSlots: 1 });
  const first = encoder.encode(PAIR_A);
  encoder.setDictionaryCapacity(5);
  encoder.receiveAck(
    encodeBlockAckFrame({
      blockId: first.blockId,
      outcome: "decoded",
      refs: [{ slot: 0, generation: 1 }],
    }),
  );
  // No caller drained the eviction: the next request still carries it, so a
  // literal block never references an entry the peer has not been told to drop.
  const next = encoder.encode([{ key: "z", value: "zzzz" }]);
  assert.deepEqual(
    next.dictionaryFrames.map((frame) => parseFrame(frame)),
    [{ type: "evict", slot: 0, generation: 1 }],
  );
  assert.equal(encoder.pendingReclaimFrameCount, 0);
});

test("the decoder reports its own occupancy against the lowered budget", () => {
  const decoder = new MetadataDecoder({ maxDictionaryBytes: 4096 });
  decoder.receiveDictionaryFrame(
    encodeInsertFrame({ slot: 0, generation: 1, key: "x-alpha", value: "a".repeat(16) }),
  );
  decoder.setDictionaryCapacity(5);
  assert.deepEqual(decoder.shrinkStatus(), {
    capacity: 5,
    dictionaryBytes: A_COST,
    withinCapacity: false,
  });
  decoder.receiveDictionaryFrame(encodeEvictFrame({ slot: 0, generation: 1 }));
  assert.deepEqual(decoder.shrinkStatus(), {
    capacity: 5,
    dictionaryBytes: 0,
    withinCapacity: true,
  });
  assert.throws(() => decoder.setDictionaryCapacity(-1), RangeError);
});

test("link shrink: stalled old insert, literal new block, reclaim on release", () => {
  const { encoder, decoder, link } = createLinkedCodec({
    maxDictionaryBytes: 4096,
    maxSlots: 1,
  });

  // Warm one entry and fully acknowledge it.
  link.encodeAndSend(PAIR_A);
  link.settle();
  assert.equal(encoder.dictionaryByteSize, A_COST);
  assert.equal(decoder.dictionaryEntryCount, 1);
  assert.equal(link.status().complete, true);

  // The old block evicts the warm entry and inserts x-old into the same slot,
  // with a fresh generation.  Its dictionary instructions are stalled.
  const old = link.encodeAndSend(OLD_PAIR);
  assert.deepEqual(
    parsed(old).map((frame) => frame.type),
    ["evict", "insert"],
  );
  const oldInsert = parsed(old).find((frame) => frame.type === "insert");
  assert.ok(oldInsert && oldInsert.type === "insert");
  assert.equal(oldInsert.generation, 2);

  // The request block overtakes its dictionary instructions and is withheld.
  link.deliverBlocks();
  assert.equal(decoder.blockedBlockCount, 1);
  assert.deepEqual(link.blockedBlockIds(), [old.blockId]);
  assert.equal(encoder.blockedBlockCount, 1);

  // Shrink below what x-old costs.  The entry is still protected, so it must
  // stay: the encoder is temporarily over budget.
  const shrinkFrames = link.shrinkDictionary(10);
  assert.deepEqual(shrinkFrames, [], "nothing can be reclaimed yet");
  assert.equal(encoder.dictionaryByteSize, OLD_COST);
  assert.equal(encoder.overCapacity, true);
  let status = link.status();
  assert.equal(status.complete, false);
  assert.equal(status.encoderWithinCapacity, false);
  assert.deepEqual(status.outstandingWatchedBlockIds, [old.blockId]);

  // A new request is literal and therefore decodable even though the old
  // block's dictionary instruction is still stalled on the other channel.
  const fresh = link.encodeAndSend([
    { key: "y", value: "0123456789" },
    { key: "y", value: "0123456789" },
  ]);
  assert.equal(fresh.dictionaryFrames.length, 0);
  assert.equal(
    blockFields(fresh.blockFrame).every((field) => field.kind === "literal"),
    true,
  );
  link.deliverBlocks();
  assert.deepEqual(decoder.getDecodedBlock(fresh.blockId)?.entries, [
    { key: "y", value: "0123456789" },
    { key: "y", value: "0123456789" },
  ]);
  assert.equal(decoder.blockedBlockCount, 1, "only the old block is still waiting");

  // The stalled dictionary instructions finally arrive: the old block can wait
  // for exactly the slot generation it was encoded against, then resume.
  link.deliverDictionary();
  assert.equal(decoder.blockedBlockCount, 0);
  assert.deepEqual(decoder.getDecodedBlock(old.blockId)?.entries, OLD_PAIR);

  // Decoding produced the old block's ack; pumping it releases the entry and
  // queues the eviction.  The decoder still holds the entry until that evict
  // is delivered, so the shrink is not yet complete.
  status = link.status();
  assert.equal(status.encoderWithinCapacity, true, "encoder reclaimed x-old");
  assert.equal(status.decoderWithinCapacity, false, "peer still holds x-old");
  assert.equal(status.complete, false);
  assert.equal(encoder.dictionaryByteSize, 0);

  const delivered = link.deliverDictionary();
  assert.equal(delivered, 1, "the reclamation evict reaches the dictionary channel");
  assert.equal(decoder.dictionaryEntryCount, 0);
  status = link.status();
  assert.equal(status.complete, true);
  assert.equal(status.pendingDictionaryFrames, 0);
  assert.deepEqual(status.outstandingWatchedBlockIds, []);
});

test("link shrink: slot reuse after completion survives a late old ack", () => {
  const { encoder, decoder, link } = createLinkedCodec({
    maxDictionaryBytes: 4096,
    maxSlots: 1,
  });

  link.encodeAndSend(PAIR_A);
  link.settle();

  const old = link.encodeAndSend(OLD_PAIR);
  link.deliverBlocks();
  link.shrinkDictionary(10);
  link.encodeAndSend([
    { key: "y", value: "0123456789" },
    { key: "y", value: "0123456789" },
  ]);
  link.deliverBlocks();

  // Release the old references and deliver the reclamation eviction.
  link.deliverDictionary();
  link.deliverDictionary();
  assert.equal(link.status().complete, true);

  // Slot 0 is free again.  A repeated small pair is admitted into it with a
  // newer generation.
  const warm1 = link.encodeAndSend([SMALL, { ...SMALL }]);
  assert.equal(warm1.dictionaryFrames.length, 1, "small pair fits the 10-byte budget");
  const insert = parseFrame(warm1.dictionaryFrames[0]);
  assert.equal(insert.type, "insert");
  if (insert.type !== "insert") return;
  assert.equal(insert.slot, 0, "the reclaimed slot is reused");
  assert.equal(insert.generation, 3);

  const warm2 = link.encodeAndSend([SMALL, { ...SMALL }]);
  assert.deepEqual(referenceFields(warm2.blockFrame), [
    { slot: 0, generation: 3 },
    { slot: 0, generation: 3 },
  ]);

  // Late feedback for the old generation must not touch the new entry.
  const staleEntry = encoder.receiveAck(
    encodeEntryAckFrame({ slot: 0, generation: 2 }),
  );
  assert.equal(staleEntry.applied, false);
  const newEntry = encoder.dictionarySnapshot().find((entry) => entry.slot === 0);
  assert.ok(newEntry);
  assert.equal(newEntry.generation, 3);
  assert.equal(newEntry.acknowledged, false);

  // A late duplicate ack for the old block changes nothing either.
  const duplicate = encoder.receiveAck(
    encodeBlockAckFrame({
      blockId: old.blockId,
      outcome: "decoded",
      refs: [{ slot: 0, generation: 2 }],
    }),
  );
  assert.equal(duplicate.applied, false);
  assert.deepEqual(
    encoder.referenceProtection().find((entry) => entry.generation === 3)
      ?.protectingBlockIds,
    [warm1.blockId, warm2.blockId],
    "both new blocks hold the reused generation",
  );
  assert.equal(encoder.getMetrics().staleAcksIgnored >= 1, true);

  // The new entry still round-trips to the peer.
  link.settle();
  assert.deepEqual(decoder.getDecodedBlock(warm2.blockId)?.entries, [SMALL, SMALL]);
});

test("an old block that waits across a shrink still decodes on its exact generation", () => {
  // Bare pair, no transport adapter: the block channel is ahead of the
  // dictionary channel, then the budget is lowered.
  const encoder = new MetadataEncoder({ maxDictionaryBytes: 4096 });
  const decoder = new MetadataDecoder();
  const bus = new FrameBus(encoder, decoder);

  const encoded = encoder.encode([
    { key: "x-late", value: "late-value-000" },
    { key: "x-late", value: "late-value-000" },
  ]);
  assert.deepEqual(
    parsed(encoded).map((frame) => frame.type),
    ["insert"],
  );
  const insert = parsed(encoded)[0];
  assert.equal(insert.type, "insert");
  if (insert.type !== "insert") return;

  // Deliver the block first; it is withheld on the (not yet delivered) insert.
  decoder.receiveBlockFrame(encoded.blockFrame);
  assert.equal(decoder.blockedBlockCount, 1);
  assert.deepEqual(decoder.blockedBlocks()[0].missing, [
    { slot: insert.slot, generation: insert.generation },
  ]);

  // Shrink below the entry's size while the old block is still withheld.
  const evictions = encoder.setDictionaryCapacity(4);
  assert.deepEqual(evictions, [], "the referenced entry cannot be reclaimed");

  // The insert that was already in flight still satisfies the exact slot
  // generation the old block was encoded against.
  for (const frame of encoded.dictionaryFrames) decoder.receiveDictionaryFrame(frame);
  assert.equal(decoder.blockedBlockCount, 0);
  assert.deepEqual(decoder.getDecodedBlock(encoded.blockId)?.entries, [
    { key: "x-late", value: "late-value-000" },
    { key: "x-late", value: "late-value-000" },
  ]);
  assert.equal(bus.pendingFrames, 0);

  // Feedback lets the encoder finish reclaiming.  The eviction it produces has
  // to be handed to the transport before the encoder reports completion.
  bus.pumpAcks();
  assert.equal(encoder.dictionaryByteSize, 0);
  assert.equal(encoder.shrinkStatus().complete, false, "reclaim evict not yet drained");
  const reclaim = encoder.drainReclaimFrames();
  assert.deepEqual(reclaim.map((frame) => parseFrame(frame)), [
    { type: "evict", slot: insert.slot, generation: insert.generation },
  ]);
  assert.equal(encoder.shrinkStatus().complete, true);
  assert.equal(bus.pendingFrames, 0);
});

test("a shrink raised again before completion adopts the latest budget", () => {
  const encoder = new MetadataEncoder({ maxDictionaryBytes: 4096, maxSlots: 1 });
  const encoded = encoder.encode(PAIR_A);
  encoder.setDictionaryCapacity(5);
  assert.equal(encoder.shrinkStatus().complete, false);

  // Raising the budget above occupancy immediately satisfies the encoder half;
  // the old block still has to be decided before completion is reported.
  encoder.setDictionaryCapacity(4096);
  let status = encoder.shrinkStatus();
  assert.equal(status.withinCapacity, true);
  assert.equal(status.complete, false);
  assert.deepEqual(status.outstandingWatchedBlockIds, [encoded.blockId]);

  encoder.receiveAck(
    encodeBlockAckFrame({
      blockId: encoded.blockId,
      outcome: "decoded",
      refs: [{ slot: 0, generation: 1 }],
    }),
  );
  status = encoder.shrinkStatus();
  assert.equal(status.complete, true);
  assert.equal(encoder.dictionaryByteSize, A_COST, "no reclaim at the larger budget");
});

test("link exposes the two-channel shrink frames exactly once", () => {
  const { link } = createLinkedCodec({ maxDictionaryBytes: 4096, maxSlots: 1 });
  link.encodeAndSend(PAIR_A);
  link.settle();

  const old = link.encodeAndSend(OLD_PAIR);
  link.deliverBlocks();
  const sent = link.shrinkDictionary(10);
  assert.deepEqual(sent, []);
  link.deliverDictionary();
  link.deliverDictionary();

  // The reclaim eviction was queued exactly once by the link, not duplicated
  // by the next encode.
  assert.equal(link.status().pendingDictionaryFrames, 0);
  const next = link.encodeAndSend([{ key: "q", value: "qqqq" }]);
  assert.equal(next.dictionaryFrames.length, 0);
  assert.equal(link.pendingDictionaryFrames, 0);
  assert.equal(link.status().complete, true);
  assert.ok(old);
});

test("a shrink interleaved with a stalled old block converges under random delivery", () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    const random = seededRandom(seed);
    const { encoder, decoder, link } = createLinkedCodec({
      maxDictionaryBytes: 4096,
      maxSlots: 2,
    });

    link.encodeAndSend(PAIR_A);
    link.encodeAndSend(PAIR_A);
    link.settle();

    // Old block: dictionary instructions queued but withheld from the peer.
    const old = link.encodeAndSend(OLD_PAIR);
    link.deliverBlocks();
    assert.equal(decoder.blockedBlockCount, 1, `seed ${seed}: old block is withheld`);

    link.shrinkDictionary(10);

    // New literal block is decodable on its own.
    const fresh = link.encodeAndSend([
      { key: `z${seed}`, value: "0123456789" },
      { key: `z${seed}`, value: "0123456789" },
    ]);
    assert.equal(fresh.dictionaryFrames.length, 0);
    link.deliverBlocks();
    assert.deepEqual(decoder.getDecodedBlock(fresh.blockId)?.entries, [
      { key: `z${seed}`, value: "0123456789" },
      { key: `z${seed}`, value: "0123456789" },
    ]);

    // Deliver the remaining dictionary and block traffic in a random order,
    // then settle; the shrink must finish with both sides inside the budget.
    while (link.pending > 0) {
      if (random() < 0.5) link.deliverDictionary(1);
      else link.deliverBlocks(1);
    }
    link.settle();
    const status = link.status();
    assert.equal(status.complete, true, `seed ${seed}: shrink should complete`);
    assert.equal(status.encoderBytes, 0);
    assert.equal(status.decoderBytes, 0);
    assert.deepEqual(decoder.getDecodedBlock(old.blockId)?.entries, OLD_PAIR);
    assert.equal(encoder.shrinkStatus().outstandingWatchedBlockIds.length, 0);
  }
});

test("malformed capacity changes are rejected", () => {
  const encoder = new MetadataEncoder({ maxDictionaryBytes: 10 });
  const decoder = new MetadataDecoder();
  assert.throws(() => encoder.setDictionaryCapacity(-1), RangeError);
  assert.throws(() => encoder.setDictionaryCapacity(1.5), RangeError);
  assert.throws(() => decoder.setDictionaryCapacity(-1), RangeError);
  // The rejected calls did not change anything.
  assert.equal(encoder.dictionaryCapacity, 10);
  assert.equal(decoder.shrinkStatus().capacity, Number.POSITIVE_INFINITY);
});

test("a block with only references to a reclaimed entry is still withheld", () => {
  // Guards the wire-level contract: an eviction never rewrites a block that
  // already names a generation; the block waits until that generation exists.
  const decoder = new MetadataDecoder();
  decoder.receiveDictionaryFrame(
    encodeInsertFrame({ slot: 0, generation: 1, key: "k", value: "v1" }),
  );
  decoder.receiveDictionaryFrame(encodeEvictFrame({ slot: 0, generation: 1 }));
  decoder.receiveBlockFrame(
    encodeRequestBlockFrame({
      blockId: 7,
      fields: [{ kind: "reference", slot: 0, generation: 1 }],
    }),
  );
  assert.equal(decoder.blockedBlockCount, 1);

  decoder.receiveDictionaryFrame(
    encodeInsertFrame({ slot: 0, generation: 2, key: "k", value: "v2" }),
  );
  assert.equal(decoder.blockedBlockCount, 1, "generation 2 does not satisfy generation 1");

  // Replaying the old generation 1 insert is a stale replay and is ignored,
  // so the withheld block stays blocked.  This is the contract that protects a
  // reused slot: only the generation a block was encoded against can satisfy
  // it, and a stale replay can never resurrect a reclaimed entry.
  decoder.receiveDictionaryFrame(
    encodeInsertFrame({ slot: 0, generation: 1, key: "k", value: "v1" }),
  );
  assert.equal(decoder.blockedBlockCount, 1);
  assert.deepEqual(decoder.blockedBlocks()[0].missing, [{ slot: 0, generation: 1 }]);
  assert.ok(TwoChannelLink);
});
