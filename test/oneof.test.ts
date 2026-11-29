/**
 * `oneof` group behaviour.
 *
 * A `oneof` group makes a set of known singular fields mutually exclusive. The
 * cases here cover:
 *
 *   - decode: the member whose occurrence is last on the wire wins; earlier
 *     members are cleared;
 *   - rewrite: a new value replaces the group at the *earliest* member
 *     position and every other old member is removed, even members that appear
 *     later on the wire (the bug a plain single-field replacement leaves behind);
 *   - rewrite when the group is absent: the new member is appended using the
 *     ordinary ascending field-number order;
 *   - one request setting two members of the same group is rejected whole;
 *   - unknown and unselected fields interleaved between the old members keep
 *     their exact bytes and relative order, comparable one by one.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildOneofIndex,
  decodeMessage,
  inspectMessage,
  normalizeSchema,
  ProtobufRewriteError,
  rewriteAndStore,
  rewriteMessage,
  type FieldSchemaInput,
  type MessageStore,
} from '../src/index.ts';
import {
  delimited,
  paddedVarint,
  scan,
  tag,
  utf8Field,
  varintField,
} from './helpers.ts';

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

function expectError(fn: () => unknown): ProtobufRewriteError {
  try {
    fn();
  } catch (error) {
    assert.ok(
      error instanceof ProtobufRewriteError,
      `expected ProtobufRewriteError, got ${String(error)}`,
    );
    return error;
  }
  assert.fail('expected a ProtobufRewriteError to be thrown');
}

// Field 1 (uint64) and field 2 (string) are one `choice` group; 3 and 5 are
// ordinary known fields outside any group.
const GROUPED: FieldSchemaInput = {
  fields: {
    1: { type: 'uint64', oneof: 'choice' },
    2: { type: 'string', oneof: 'choice' },
    3: 'uint64',
    5: 'bytes',
  },
};

test('decode keeps only the group member that appears last on the wire', () => {
  const field1First = Buffer.concat([
    varintField(1, 5n),
    utf8Field(2, 'later-wins'),
  ]);

  const decodedA = decodeMessage(field1First, GROUPED);
  assert.equal(decodedA.fields.has(1), false, 'earlier group member is cleared');
  assert.equal(decodedA.fields.get(2)!.value, 'later-wins');
  assert.deepEqual(decodedA.oneofGroups.get('choice'), {
    name: 'choice',
    fieldNumber: 2,
  });

  const field2First = Buffer.concat([
    utf8Field(2, 'earlier'),
    varintField(1, 9n),
  ]);

  const decodedB = decodeMessage(field2First, GROUPED);
  assert.equal(decodedB.fields.has(2), false, 'earlier group member is cleared');
  assert.equal(decodedB.fields.get(1)!.value, 9n);
  assert.equal(decodedB.oneofGroups.get('choice')!.fieldNumber, 1);
});

test('decode resolves a group winner across repeated member occurrences', () => {
  // Wire order: 1, 2, 1 -> the final member occurrence is field 1.
  const input = Buffer.concat([
    varintField(1, 1n),
    utf8Field(2, 'middle'),
    varintField(1, 3n),
  ]);

  const decoded = decodeMessage(input, GROUPED);
  assert.deepEqual([...decoded.fields.keys()], [1]);
  assert.equal(decoded.fields.get(1)!.value, 3n);
  assert.equal(decoded.fields.get(1)!.occurrences, 2);
  assert.equal(decoded.oneofGroups.get('choice')!.fieldNumber, 1);
});

test('decode leaves non-group fields and unknown fields untouched', () => {
  const unknown = delimited(90, Buffer.from([0xaa, 0xbb]));
  const input = Buffer.concat([
    varintField(1, 1n),
    unknown,
    utf8Field(2, 'x'),
    varintField(3, 7n),
  ]);

  const decoded = decodeMessage(input, GROUPED);
  assert.equal(decoded.fields.get(2)!.value, 'x');
  assert.equal(decoded.fields.get(3)!.value, 7n);
  assert.equal(decoded.fields.has(1), false);
  assert.deepEqual(decoded.unknownFields.map((field) => hex(field.bytes)), [hex(unknown)]);
});

test('rewrite replaces the earliest member position and removes the later old member', () => {
  // The exact bug from the brief: field 1 appears first, field 2 later. A plain
  // single-field replacement of field 1 leaves field 2 to win; the group-aware
  // rewrite removes it.
  const u1 = delimited(90, Buffer.from([0xde, 0xad]));
  const u2 = Buffer.concat([tag(91, 5), Buffer.from([1, 2, 3, 4])]);
  const f3 = varintField(3, 7n);
  const f5 = delimited(5, Buffer.from([0xff]));

  const input = Buffer.concat([
    varintField(1, 1n), // earliest group member (anchor)
    u1,
    utf8Field(2, 'old'), // later group member that used to win
    f3,
    u2,
    f5,
  ]);

  // Sanity check the starting state the brief describes.
  assert.equal(decodeMessage(input, GROUPED).fields.get(2)!.value, 'old');

  const output = rewriteMessage(input, GROUPED, { 1: 42n });
  const fields = scan(output);

  assert.deepEqual(
    fields.map((field) => field.fieldNumber),
    [1, 90, 3, 91, 5],
  );
  assert.equal(fields[0]!.raw.toString('hex'), varintField(1, 42n).toString('hex'));
  // Unknown and unselected fields: exact bytes, one, by one, in relative order.
  assert.equal(fields[1]!.raw.toString('hex'), u1.toString('hex'));
  assert.equal(fields[2]!.raw.toString('hex'), f3.toString('hex'));
  assert.equal(fields[3]!.raw.toString('hex'), u2.toString('hex'));
  assert.equal(fields[4]!.raw.toString('hex'), f5.toString('hex'));

  const decoded = decodeMessage(output, GROUPED);
  assert.deepEqual([...decoded.fields.keys()].sort((a, b) => a - b), [1, 3, 5]);
  assert.equal(decoded.fields.get(1)!.value, 42n);
  assert.equal(decoded.oneofGroups.get('choice')!.fieldNumber, 1);
});

test('rewrite anchors on the earliest member even when the target appears later', () => {
  const u1 = delimited(90, Buffer.from([1]));
  const u2 = delimited(91, Buffer.from([2]));
  const f3 = varintField(3, 4n);

  const input = Buffer.concat([
    utf8Field(2, 'first-on-wire'), // earliest member; target member 1 comes later
    u1,
    varintField(1, 5n),
    u2,
    f3,
  ]);

  const output = rewriteMessage(input, GROUPED, { 2: 'new' });
  const fields = scan(output);

  assert.deepEqual(
    fields.map((field) => field.fieldNumber),
    [2, 90, 91, 3],
  );
  assert.equal(fields[0]!.raw.toString('hex'), utf8Field(2, 'new').toString('hex'));
  assert.equal(fields[1]!.raw.toString('hex'), u1.toString('hex'));
  assert.equal(fields[2]!.raw.toString('hex'), u2.toString('hex'));
  assert.equal(fields[3]!.raw.toString('hex'), f3.toString('hex'));
});

test('rewrite removes every occurrence of every old member of the group', () => {
  const input = Buffer.concat([
    varintField(1, 1n),
    utf8Field(2, 'a'),
    varintField(1, 2n),
    utf8Field(2, 'b'),
  ]);

  const output = rewriteMessage(input, GROUPED, { 2: 'only' });
  const fields = scan(output);

  assert.deepEqual(fields.map((field) => field.fieldNumber), [2]);
  assert.equal(fields[0]!.raw.toString('hex'), utf8Field(2, 'only').toString('hex'));
});

test('rewrite of an absent group appends using the ordinary field-number order', () => {
  const f3 = varintField(3, 7n);
  const unknown = delimited(90, Buffer.from([9]));

  const onlyGroup = rewriteMessage(Buffer.concat([f3, unknown]), GROUPED, { 2: 'added' });
  assert.deepEqual(
    scan(onlyGroup).map((field) => field.fieldNumber),
    [3, 90, 2],
  );

  const mixed = rewriteMessage(
    Buffer.concat([f3, unknown]),
    GROUPED,
    { 5: Buffer.from([0x01]), 1: 8n, 3: 9n },
  );
  // Field 3 is replaced in place; the absent group member 1 and absent field 5
  // are appended in ascending field-number order.
  const fields = scan(mixed);
  assert.deepEqual(fields.map((field) => field.fieldNumber), [3, 90, 1, 5]);
  assert.equal(fields[0]!.raw.toString('hex'), varintField(3, 9n).toString('hex'));
  assert.equal(fields[1]!.raw.toString('hex'), unknown.toString('hex'));
  assert.equal(fields[2]!.raw.toString('hex'), varintField(1, 8n).toString('hex'));
  assert.equal(fields[3]!.raw.toString('hex'), delimited(5, Buffer.from([0x01])).toString('hex'));
});

test('unknown fields between two old members survive with identical bytes and order', () => {
  const unknowns = [
    Buffer.concat([tag(90, 0), Buffer.from([0x96, 0x01])]), // varint value spanning two bytes
    delimited(91, Buffer.from([0xff, 0xfe])), // invalid UTF-8 payload, opaque
    Buffer.concat([tag(92, 5), Buffer.from([0xde, 0xad, 0xbe, 0xef])]),
    // Field 95 (wire type 0) with an over-long three-byte tag and an over-long
    // value varint. Tag 95*8 = 760 = 0x2f8 -> canonical [0xf8, 0x05]; here it is
    // padded with a zero continuation group.
    Buffer.concat([Buffer.from([0xf8, 0x85, 0x00]), paddedVarint(7, 3)]),
  ];

  const pieces: Buffer[] = [
    varintField(1, 1n), // earliest group member
    unknowns[0]!,
    utf8Field(2, 'old'), // later group member
    unknowns[1]!,
    varintField(1, 2n), // duplicate of the target member
    unknowns[2]!,
    unknowns[3]!,
  ];
  const input = Buffer.concat(pieces);

  const output = rewriteMessage(input, GROUPED, { 1: 100n });
  const fields = scan(output);

  // Exactly one group member remains, at the earliest position.
  assert.deepEqual(
    fields.filter((field) => field.fieldNumber === 1 || field.fieldNumber === 2).map((field) => field.fieldNumber),
    [1],
  );
  assert.equal(fields[0]!.raw.toString('hex'), varintField(1, 100n).toString('hex'));

  // Every unknown field appears once, in the original relative order, with its
  // original bytes.
  const unknownOut = fields.filter((field) => field.fieldNumber >= 90);
  assert.deepEqual(
    unknownOut.map((field) => field.raw.toString('hex')),
    unknowns.map((bytes) => bytes.toString('hex')),
  );

  const decoded = decodeMessage(output, GROUPED);
  assert.deepEqual(
    decoded.unknownFields.map((field) => hex(field.bytes)),
    unknowns.map((bytes) => hex(bytes)),
  );
});

test('two groups are rewritten independently in one request', () => {
  const schema: FieldSchemaInput = {
    fields: {
      1: { type: 'uint64', oneof: 'a' },
      2: { type: 'string', oneof: 'a' },
      3: 'uint64',
      4: { type: 'uint64', oneof: 'b' },
      6: { type: 'uint64', oneof: 'b' },
    },
  };

  const input = Buffer.concat([
    utf8Field(2, 'a-old'), // group a anchor
    varintField(3, 30n),
    varintField(4, 40n), // group b anchor
    varintField(6, 60n), // later member b
  ]);

  const output = rewriteMessage(input, schema, { 1: 11n, 6: 66n });
  const fields = scan(output);

  assert.deepEqual(fields.map((field) => field.fieldNumber), [1, 3, 6]);
  assert.equal(fields[0]!.raw.toString('hex'), varintField(1, 11n).toString('hex'));
  assert.equal(fields[1]!.raw.toString('hex'), varintField(3, 30n).toString('hex'));
  assert.equal(fields[2]!.raw.toString('hex'), varintField(6, 66n).toString('hex'));
});

test('setting two members of the same group rejects the whole rewrite', () => {
  const input = Buffer.concat([varintField(1, 1n), utf8Field(2, 'x')]);

  const error = expectError(() => rewriteMessage(input, GROUPED, { 1: 2n, 2: 'y' }));
  assert.equal(error.code, 'INVALID_REPLACEMENT');
  assert.match(error.message, /oneof group "choice"/);
  assert.match(error.message, /1 and 2|2 and 1/);

  // Object and Map forms are both rejected.
  const mapError = expectError(() =>
    rewriteMessage(input, GROUPED, new Map<number, unknown>([
      [2, 'y'],
      [1, 2n],
    ]) as never),
  );
  assert.equal(mapError.code, 'INVALID_REPLACEMENT');

  // One member per group is fine.
  assert.doesNotThrow(() => rewriteMessage(input, GROUPED, { 1: 2n }));
});

test('the group conflict is rejected before parsing and before any publish', () => {
  // Malformed (truncated) input: if parsing ran first this would be TRUNCATED.
  const truncated = varintField(1, 1n).subarray(0, 1);
  const error = expectError(() => rewriteMessage(truncated, GROUPED, { 1: 2n, 2: 'y' }));
  assert.equal(error.code, 'INVALID_REPLACEMENT');

  const calls: Uint8Array[] = [];
  const store: MessageStore = { write: (bytes) => calls.push(bytes) };
  assert.throws(
    () =>
      rewriteAndStore({
        input: Buffer.concat([varintField(1, 1n)]),
        schema: GROUPED,
        replacements: { 1: 2n, 2: 'y' },
        store,
      }),
    (thrown: unknown) =>
      thrown instanceof ProtobufRewriteError && thrown.code === 'INVALID_REPLACEMENT',
  );
  assert.equal(calls.length, 0, 'store must not be called when the group conflicts');
});

test('all schema spellings describe the same group', () => {
  const input = Buffer.concat([varintField(1, 1n), utf8Field(2, 'old')]);

  const perField: FieldSchemaInput = {
    1: { type: 'uint64', oneof: 'choice' },
    2: { type: 'string', oneof: 'choice' },
  };
  const wrapper = GROUPED;
  const descriptorArray: FieldSchemaInput = [
    { fieldNumber: 1, type: 'uint64', oneof: 'choice' },
    { fieldNumber: 2, type: 'string', oneof: 'choice' },
  ];
  const viaOptions = rewriteMessage(
    input,
    { 1: 'uint64', 2: 'string' },
    { 1: 7n },
    { oneof: { choice: [1, 2] } },
  );
  const viaOptionsMap = rewriteMessage(
    input,
    { 1: 'uint64', 2: 'string' },
    { 1: 7n },
    { oneofs: new Map([['choice', [1, 2]]]) },
  );

  const expected = Buffer.concat([varintField(1, 7n)]).toString('hex');
  for (const schema of [perField, wrapper, descriptorArray]) {
    assert.equal(hex(rewriteMessage(input, schema, { 1: 7n })), expected);
  }
  assert.equal(hex(viaOptions), expected);
  assert.equal(hex(viaOptionsMap), expected);

  // The option-level group also drives decoding.
  const decoded = decodeMessage(input, { 1: 'uint64', 2: 'string' }, { oneof: { choice: [1, 2] } });
  assert.equal(decoded.fields.has(1), false);
  assert.equal(decoded.fields.get(2)!.value, 'old');
});

test('normalizeSchema and buildOneofIndex expose the group structure', () => {
  const normalized = normalizeSchema(GROUPED);
  assert.equal(normalized.get(1)!.oneof, 'choice');
  assert.equal(normalized.get(2)!.oneof, 'choice');
  assert.equal(normalized.get(3)!.oneof, null);

  const index = buildOneofIndex(normalized);
  assert.deepEqual(index.groups.get('choice'), [1, 2]);
  assert.equal(index.groupOfField.get(1), 'choice');
  assert.equal(index.groupOfField.get(3), undefined);
});

test('inspectMessage still lists every occurrence, group or not', () => {
  const input = Buffer.concat([
    varintField(1, 1n),
    utf8Field(2, 'x'),
    varintField(1, 2n),
  ]);
  assert.deepEqual(
    inspectMessage(input, GROUPED).map((span) => span.fieldNumber),
    [1, 2, 1],
  );
});

test('invalid group descriptions are rejected as INVALID_SCHEMA', () => {
  const cases: Array<[string, unknown]> = [
    [
      'field in two groups',
      { fields: { 1: 'uint64', 2: 'string', 3: 'uint64' }, oneof: { a: [1, 2], b: [2, 3] } },
    ],
    [
      'per-field group conflicts with wrapper group',
      { fields: { 1: { type: 'uint64', oneof: 'a' }, 2: 'string' }, oneof: { b: [1, 2] } },
    ],
    [
      'repeated member',
      { fields: { 1: { type: 'uint64', repeated: true }, 2: 'string' }, oneof: { a: [1, 2] } },
    ],
    [
      'per-field oneof on a repeated field',
      { 1: { type: 'uint64', repeated: true, oneof: 'a' } },
    ],
    [
      'undeclared member',
      { fields: { 1: 'uint64' }, oneof: { a: [1, 9] } },
    ],
    [
      'empty group',
      { fields: { 1: 'uint64' }, oneof: { a: [] } },
    ],
    [
      'non-integer member',
      { fields: { 1: 'uint64' }, oneof: { a: [1.5] } },
    ],
    [
      'member zero',
      { fields: { 1: 'uint64' }, oneof: { a: [0] } },
    ],
    [
      'non-array members',
      { fields: { 1: 'uint64' }, oneof: { a: 'nope' } },
    ],
    [
      'conflicting per-field group aliases',
      { 1: { type: 'uint64', oneof: 'a', oneofName: 'b' } },
    ],
    [
      'non-string group name',
      { 1: { type: 'uint64', oneof: 7 } },
    ],
  ];

  for (const [name, schema] of cases) {
    const error = expectError(() => rewriteMessage(Buffer.alloc(0), schema as FieldSchemaInput, {}));
    assert.equal(error.code, 'INVALID_SCHEMA', name);
  }

  // Option-level group validation runs too.
  const optionError = expectError(() =>
    rewriteMessage(Buffer.alloc(0), { 1: 'uint64' }, {}, { oneof: { a: [1, 2] } }),
  );
  assert.equal(optionError.code, 'INVALID_SCHEMA');
});

test('a repeated field may not join a group through options either', () => {
  const error = expectError(() =>
    rewriteMessage(
      Buffer.alloc(0),
      { 1: { type: 'uint64', repeated: true }, 2: 'string' },
      {},
      { oneof: { a: [1, 2] } },
    ),
  );
  assert.equal(error.code, 'INVALID_SCHEMA');
});

test('a group with no replacement still preserves all member bytes verbatim', () => {
  const input = Buffer.concat([
    varintField(1, 1n),
    delimited(90, Buffer.from([7])),
    utf8Field(2, 'x'),
  ]);
  assert.equal(hex(rewriteMessage(input, GROUPED, {})), hex(input));
});

test('replacing a member absent from the input moves the value to the surviving member position', () => {
  // Only field 2 (a non-target member) is on the wire; we set field 1. Field 1
  // is absent, so it must replace the group at field 2's earliest position,
  // not be appended at the end.
  const input = Buffer.concat([
    utf8Field(2, 'a'),
    varintField(3, 9n),
  ]);

  const output = rewriteMessage(input, GROUPED, { 1: 5n });
  assert.deepEqual(
    scan(output).map((field) => field.fieldNumber),
    [1, 3],
  );
  assert.equal(scan(output)[0]!.raw.toString('hex'), varintField(1, 5n).toString('hex'));
  assert.equal(decodeMessage(output, GROUPED).oneofGroups.get('choice')!.fieldNumber, 1);
});

test('a fully absent group participates in the ascending append order', () => {
  const input = varintField(3, 1n);
  const output = rewriteMessage(input, GROUPED, { 2: 'q', 5: Buffer.from([0x01]) });

  // Group absent, so its member (2) is appended with the other missing field (5)
  // in ascending field-number order.
  assert.deepEqual(
    scan(output).map((field) => field.fieldNumber),
    [3, 2, 5],
  );
  assert.equal(scan(output)[1]!.raw.toString('hex'), utf8Field(2, 'q').toString('hex'));
});

test('an unknown field before the earliest member keeps its position and bytes', () => {
  const u0 = Buffer.concat([tag(90, 0), Buffer.from([5])]);
  const u1 = utf8Field(91, 'mid');
  const input = Buffer.concat([
    u0, // unknown before any group member
    utf8Field(2, 'old'), // earliest group member (the anchor)
    u1, // unknown between the two old members
    varintField(1, 3), // later old member
  ]);

  const output = rewriteMessage(input, GROUPED, { 1: 42n });
  const fields = scan(output);

  assert.deepEqual(fields.map((field) => field.fieldNumber), [90, 1, 91]);
  assert.equal(fields[0]!.raw.toString('hex'), u0.toString('hex'));
  assert.equal(fields[1]!.raw.toString('hex'), varintField(1, 42n).toString('hex'));
  assert.equal(fields[2]!.raw.toString('hex'), u1.toString('hex'));
});

test('duplicate target member occurrences collapse to the first one', () => {
  // Two occurrences of the group's target member 1, with field 2 later. The
  // anchor is field 1's first occurrence, so both field-1 occurrences collapse
  // there and field 2 is removed.
  const input = Buffer.concat([
    varintField(1, 1n),
    varintField(1, 2n),
    utf8Field(2, 'z'),
  ]);
  const output = rewriteMessage(input, GROUPED, { 1: 10n });
  assert.deepEqual(
    scan(output).map((field) => field.fieldNumber),
    [1],
  );
  assert.equal(scan(output)[0]!.raw.toString('hex'), varintField(1, 10n).toString('hex'));
});

