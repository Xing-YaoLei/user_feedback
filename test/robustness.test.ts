/**
 * Robustness: arbitrary corruption must be rejected with a `CodecError` (or,
 * rarely, decode to *something*) — never crash with a `TypeError` or similar,
 * and never hang.
 *
 * This is the "malformed input" property that fuzzing catches cheaply: it does
 * not assert a particular outcome, only that the decoder stays within its
 * declared error surface.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCodebook,
  CodecError,
  decodeBatch,
  decodeStreamIncrementally,
  encodeBatch,
  type StreamToken,
} from "../src/index.ts";
import { Rng } from "./helpers/rng.ts";

function sample(): { bytes: Uint8Array; tokens: StreamToken[] } {
  const codebook = buildCodebook({
    methods: [
      { methodId: 0x11111111, frequency: 400 },
      { methodId: 0x22222222, frequency: 200 },
      { methodId: 0x33333333, frequency: 60 },
    ],
    escapeFrequency: 9,
    maxCodeLength: 4,
  });
  const tokens: StreamToken[] = [
    { methodId: 0x11111111 },
    { methodId: 0xabcdefab },
    { methodId: 0x22222222 },
    { methodId: 0x33333333 },
    { methodId: 0x99999999 },
  ];
  return { bytes: encodeBatch(codebook, tokens).bytes, tokens };
}

function attempt(action: () => void): "ok" | "codec" | "other" {
  try {
    action();
    return "ok";
  } catch (error) {
    if (error instanceof CodecError) return "codec";
    return "other";
  }
}

describe("corruption robustness", () => {
  it("single-bit flips never raise non-CodecError exceptions (2000 flips)", () => {
    const { bytes } = sample();
    const totalBits = bytes.length * 8;
    for (let trial = 0; trial < 2000; trial++) {
      const position = trial % totalBits;
      const corrupted = Uint8Array.from(bytes);
      corrupted[position >> 3]! ^= 1 << (7 - (position & 7));
      const outcome = attempt(() => decodeBatch(corrupted));
      assert.notEqual(outcome, "other", `bit ${position}: non-CodecError thrown`);
    }
  });

  it("random multi-bit corruption never raises non-CodecError exceptions", () => {
    const rng = new Rng(0xbadf00d);
    const { bytes } = sample();
    for (let trial = 0; trial < 800; trial++) {
      const corrupted = Uint8Array.from(bytes);
      const flips = rng.int(1, 12);
      for (let i = 0; i < flips; i++) {
        const position = rng.nextUint32() % (corrupted.length * 8);
        corrupted[position >> 3]! ^= 1 << (7 - (position & 7));
      }
      const outcome = attempt(() => decodeBatch(corrupted));
      assert.notEqual(outcome, "other", `trial ${trial}: non-CodecError thrown`);
    }
  });

  it("random byte truncation never raises non-CodecError exceptions", () => {
    const { bytes } = sample();
    for (let cut = 0; cut < bytes.length; cut++) {
      const outcome = attempt(() => decodeBatch(bytes.slice(0, cut)));
      assert.notEqual(outcome, "other", `cut ${cut}: non-CodecError thrown`);
    }
  });

  it("random garbage with a valid magic is rejected cleanly", () => {
    const rng = new Rng(0x13579bdf);
    const magic = Uint8Array.from([0x52, 0x4d, 0x43, 0x31]);
    for (let trial = 0; trial < 500; trial++) {
      const length = rng.int(4, 40);
      const garbage = new Uint8Array(length);
      for (let i = 0; i < length; i++) garbage[i] = rng.nextUint32() & 0xff;
      garbage.set(magic, 0);
      const outcome = attempt(() => decodeBatch(garbage));
      assert.notEqual(outcome, "other", `trial ${trial}: non-CodecError thrown`);
    }
  });

  it("streaming decoder stays within CodecError on corrupted input", () => {
    const rng = new Rng(0x2468ace0);
    const { bytes } = sample();
    for (let trial = 0; trial < 300; trial++) {
      const corrupted = Uint8Array.from(bytes);
      for (let i = 0; i < rng.int(1, 8); i++) {
        const position = rng.nextUint32() % (corrupted.length * 8);
        corrupted[position >> 3]! ^= 1 << (7 - (position & 7));
      }
      const chunks: Uint8Array[] = [];
      let offset = 0;
      while (offset < corrupted.length) {
        const size = rng.int(1, 6);
        chunks.push(corrupted.slice(offset, offset + size));
        offset += size;
      }
      const outcome = attempt(() => decodeStreamIncrementally(chunks));
      assert.notEqual(outcome, "other", `trial ${trial}: non-CodecError thrown`);
    }
  });

  it("every CodecError from corruption carries a sane bit position", () => {
    const { bytes } = sample();
    const totalBits = bytes.length * 8;
    for (let position = 0; position < totalBits; position++) {
      const corrupted = Uint8Array.from(bytes);
      corrupted[position >> 3]! ^= 1 << (7 - (position & 7));
      try {
        decodeBatch(corrupted);
      } catch (error) {
        assert.ok(error instanceof CodecError, `bit ${position}: wrong error type`);
        assert.ok(
          Number.isInteger(error.bitPosition) && error.bitPosition >= 0,
          `bit ${position}: bad position ${error.bitPosition}`,
        );
      }
    }
  });
});
