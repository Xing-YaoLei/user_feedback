/**
 * Demonstrates the codec end to end:
 *
 *   1. build an optimal length-limited codebook from method frequencies;
 *   2. print the table (lengths and canonical codewords);
 *   3. encode a batch mixing known and unknown methods;
 *   4. decode it back — including from deliberately awkward chunk splits;
 *   5. show the exact optimality check against brute force.
 *
 * Run with `npm start`.
 */

import {
  buildCodebook,
  computeOptimalLengths,
  decodeBatch,
  encodeBatch,
  ESCAPE_KEY,
  type StreamToken,
} from "../src/index.ts";
import { bruteForceOptimal } from "../test/helpers/bruteforce.ts";

const methods = [
  { methodId: 0x01020304, frequency: 5000 },
  { methodId: 0xdeadbeef, frequency: 1200 },
  { methodId: 0x00000007, frequency: 300 },
  { methodId: 0x00c0ffee, frequency: 40 },
];
const escapeFrequency = 17;
const maxCodeLength = 5;

const codebook = buildCodebook({ methods, escapeFrequency, maxCodeLength });

console.log(`max code length L = ${maxCodeLength}`);
console.log("symbols in table order (frequency desc, id asc, escape last):");
for (let i = 0; i < codebook.symbols.length; i++) {
  const symbol = codebook.symbols[i]!;
  const entry = codebook.table.byKey.get(symbol.isEscape ? ESCAPE_KEY : symbol.methodId)!;
  console.log(
    `  ${symbol.isEscape ? "escape" : `method 0x${symbol.methodId.toString(16).padStart(8, "0")}`}` +
      `  freq=${symbol.frequency.toString().padStart(5)}` +
      `  len=${entry.length}` +
      `  code=${entry.code.toString(2).padStart(entry.length, "0")}`,
  );
}

const tokens: StreamToken[] = [
  { methodId: 0x01020304 },
  { methodId: 0x99999999 }, // unknown
  { methodId: 0x00000007 },
  { methodId: 0x00c0ffee },
  { methodId: 0xdeadbeef },
  { methodId: 0xffffffff }, // unknown
];
const frame = encodeBatch(codebook, tokens);
console.log(
  `\nframe: ${frame.bytes.length} bytes, payload ${frame.payloadBitLength} bits` +
    ` (${frame.knownTokenCount} known, ${frame.unknownTokenCount} unknown tokens)`,
);
console.log(`hex: ${Buffer.from(frame.bytes).toString("hex")}`);

const decoded = decodeBatch(frame.bytes);
console.log(
  `decoded ids: ${decoded.methodIds.map((id) => `0x${id.toString(16)}`).join(", ")}`,
);
console.log(
  `unknown mask: ${decoded.unknownMask.map((mask) => (mask ? "U" : "K")).join("")}`,
);

// Decode from single-byte chunks: codewords and escape payloads straddle them.
const chunked = decodeBatch(Array.from(frame.bytes, (byte) => Uint8Array.from([byte])));
console.log(
  `byte-by-byte decode matches: ${JSON.stringify(chunked.methodIds) === JSON.stringify(decoded.methodIds)}`,
);

// Optimality check: brute force over all non-decreasing length vectors.
const frequencies = codebook.symbols.map((symbol) => symbol.frequency);
const reference = bruteForceOptimal(frequencies, maxCodeLength)!;
console.log(`\noptimal cost = ${codebook.cost} bits per frequency unit`);
console.log(
  `brute-force  = ${reference.cost} bits per frequency unit ` +
    `(lengths ${reference.lengths.join(",")}; matches=${reference.cost === codebook.cost && JSON.stringify(reference.lengths) === JSON.stringify([...codebook.lengths])})`,
);
console.log(
  `re-solve is deterministic: ${JSON.stringify(
    computeOptimalLengths(codebook.symbols, { maxCodeLength }).lengths,
  ) === JSON.stringify([...codebook.lengths])}`,
);
