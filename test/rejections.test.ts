/**
 * Rejections: unknown fields, list length gaps, range violations, duplicate
 * response keys, invalid budgets, and budget overruns with provenance.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admit } from '../src/index.ts';
import { baseFields, expectAdmitted, expectAuditable, expectRejected } from './helpers.ts';

test('unknown field is rejected with its path', () => {
  const fields = baseFields();
  const rejection = expectRejected(
    { selection: { field: 'user', children: [{ field: 'nope' }] }, fields },
    'UNKNOWN_FIELD',
  );
  assert.equal(rejection.rejection.path, 'user.nope');
});

test('top-level unknown field is rejected', () => {
  const rejection = expectRejected({ selection: { field: 'nope' }, fields: baseFields() }, 'UNKNOWN_FIELD');
});

test('missing list length with no default is rejected, never guessed', () => {
  const fields = baseFields();
  const rejection = expectRejected(
    {
      selection: { field: 'friends', children: [{ field: 'id' }] },
      fields,
    },
    'MISSING_LIST_LENGTH',
  );
  assert.equal(rejection.rejection.parameter?.argument, 'first');
  assert.equal(rejection.rejection.path, 'friends');
});

test('an unbound length variable is a missing length, not a default fallback', () => {
  const fields = baseFields();
  // posts has a default; supplying an argument whose variable is unbound must
  // not silently use the default.
  const rejection = expectRejected(
    {
      selection: {
        field: 'posts',
        arguments: { first: { $var: 'take' } },
        children: [{ field: 'title' }],
      },
      fields,
    },
    'MISSING_LIST_LENGTH',
  );
  assert.equal(rejection.rejection.parameter?.variable, 'take');
});

test('a length below the declared minimum is rejected', () => {
  const fields = {
    ...baseFields(),
    limited: {
      baseCost: 1,
      type: {
        kind: 'list',
        of: { kind: 'object' },
        lengthArgument: 'first',
        minLength: 3,
        maxLength: 10,
      },
    },
  };
  const rejection = expectRejected(
    {
      selection: { field: 'limited', arguments: { first: 1 }, children: [{ field: 'id' }] },
      fields,
    },
    'LIST_LENGTH_OUT_OF_RANGE',
  );
  assert.equal(rejection.rejection.parameter?.value, 1);
});

test('a length above the declared maximum is rejected', () => {
  const fields = baseFields();
  const rejection = expectRejected(
    {
      selection: { field: 'friends', arguments: { first: 101 }, children: [{ field: 'id' }] },
      fields,
    },
    'LIST_LENGTH_OUT_OF_RANGE',
  );
  assert.equal(rejection.rejection.parameter?.value, 101);
});

test('a non-integer length is rejected', () => {
  const fields = baseFields();
  expectRejected(
    {
      selection: { field: 'friends', arguments: { first: 2.5 }, children: [{ field: 'id' }] },
      fields,
    },
    'LIST_LENGTH_OUT_OF_RANGE',
  );
});

test('a negative length is rejected', () => {
  const fields = baseFields();
  expectRejected(
    {
      selection: { field: 'friends', arguments: { first: -1 }, children: [{ field: 'id' }] },
      fields,
    },
    'LIST_LENGTH_OUT_OF_RANGE',
  );
});

test('a length variable bound to a non-integer is rejected with its variable', () => {
  const fields = baseFields();
  const rejection = expectRejected(
    {
      selection: {
        field: 'friends',
        arguments: { first: { $var: 'n' } },
        children: [{ field: 'id' }],
      },
      fields,
      variables: { n: 1.5 },
    },
    'LIST_LENGTH_OUT_OF_RANGE',
  );
  assert.equal(rejection.rejection.parameter?.variable, 'n');
});

test('duplicate response key with different arguments is rejected', () => {
  const fields = baseFields();
  expectRejected(
    {
      selection: {
        field: 'user',
        children: [
          { field: 'friends', arguments: { first: 2 }, children: [{ field: 'id' }] },
          { field: 'friends', arguments: { first: 9 }, children: [{ field: 'id' }] },
        ],
      },
      fields,
    },
    'DUPLICATE_RESPONSE_KEY_CONFLICT',
  );
});

test('cost over budget is rejected with total, budget, and the multiplier path', () => {
  const fields = baseFields();
  const request = {
    selection: { field: 'user', children: [{ field: 'friends', arguments: { first: 5 }, children: [{ field: 'id' }] }] },
    fields,
  } as const;
  // user 1 + (friends 1 + 5 * id 1) = 1 + 6 = 7.
  const admitted = admit({ ...request, maxCost: 7 });
  assert.equal(admitted.admitted, true);
  const equalBudget = admit({ ...request, maxCost: 7n });
  assert.equal(equalBudget.admitted, true);

  const over = admit({ ...request, maxCost: 6 });
  assert.equal(over.admitted, false);
  assert.ok(!over.admitted);
  assert.equal(over.rejection.code, 'COST_EXCEEDED');
  assert.equal(over.rejection.totalExact, '7');
  assert.equal(over.rejection.maxCostExact, '6');
  // The dominant path names the driving length parameter and its argument value.
  assert.equal(over.rejection.multiplierPath?.factors.length, 1);
  assert.equal(over.rejection.multiplierPath?.factors[0].argument, 'first');
  assert.equal(over.rejection.multiplierPath?.factors[0].valueExact, '5');
  assert.equal(over.rejection.multiplierPath?.parameters[0].value, 5);
  // A rejection still carries the reviewable breakdown computed so far.
  assert.ok(over.breakdown !== undefined);
  expectAuditable(over.breakdown!);
});

test('a rejection carries the fragments that drove an over-budget cost', () => {
  const fields = baseFields();
  const over = admit({
    selection: {
      field: 'user',
      children: [
        {
          field: 'friends',
          arguments: { first: { $var: 'take' } },
          children: [{ fragment: 'Wide' }],
        },
      ],
    },
    fragments: [
      { name: 'Wide', children: [{ field: 'biography' }] },
    ],
    variables: { take: 50 },
    fields: {
      ...fields,
      biography: { baseCost: 10, type: { kind: 'scalar' } },
    },
    maxCost: 100,
  });
  assert.equal(over.admitted, false);
  assert.ok(!over.admitted);
  assert.equal(over.rejection.code, 'COST_EXCEEDED');
  // user 1 + friends 1 + 50 * 10 = 502 > 100.
  assert.equal(over.rejection.totalExact, '502');
  const factor = over.rejection.multiplierPath?.factors[0];
  assert.equal(factor?.argument, 'first');
  assert.equal(factor?.valueExact, '50');
  // The fragment contributed the *sub-selection* that the multiplier prices,
  // so its provenance is carried by the chain rather than by the friends node
  // itself (which is written at the request root).
  assert.ok(over.rejection.multiplierPath?.sourceFragments.includes('Wide'));
  assert.ok(over.rejection.sourceFragments?.includes('Wide'));
  assert.equal(over.rejection.parameters?.[0].variable, 'take');
});

test('an invalid budget is rejected rather than treated as absent', () => {
  const fields = baseFields();
  const negative = admit({ selection: { field: 'name' }, fields, maxCost: -1 });
  assert.equal(negative.admitted, false);
  assert.ok(!negative.admitted);
  assert.equal(negative.rejection.code, 'INVALID_BUDGET');

  const fractional = admit({ selection: { field: 'name' }, fields, maxCost: 2.5 });
  assert.equal(fractional.admitted, false);
  assert.ok(!fractional.admitted);
  assert.equal(fractional.rejection.code, 'INVALID_BUDGET');
});

test('a budget equal to the total admits (boundary is inclusive)', () => {
  const fields = baseFields();
  const result = expectAdmitted({ selection: { field: 'name' }, fields, maxCost: 2 });
  assert.equal(result.breakdown.totalExact, '2');
});

test('no budget admits any cost', () => {
  const fields = baseFields();
  const huge = {
    ...fields,
    bucket: {
      baseCost: 0,
      type: {
        kind: 'list',
        of: { kind: 'object' },
        lengthArgument: 'n',
        minLength: 0,
        maxLength: Number.MAX_SAFE_INTEGER,
      },
    },
    unit: { baseCost: 1_000_000_000n, type: { kind: 'scalar' } },
  };
  const result = expectAdmitted({
    selection: {
      field: 'bucket',
      arguments: { n: Number.MAX_SAFE_INTEGER },
      children: [{ field: 'unit' }],
    },
    fields: huge,
  });
  assert.equal(result.breakdown.exact, false);
  expectAuditable(result.breakdown);
});

test('malformed field descriptions are rejected, not priced as zero', () => {
  const rejection = expectRejected(
    {
      selection: { field: 'broken' },
      fields: { broken: { baseCost: -1, type: { kind: 'scalar' } } },
    },
    'INVALID_FIELD_DESCRIPTION',
  );
  assert.ok(rejection.rejection.message.length > 0);
});

test('a list whose element type is not an object is rejected', () => {
  expectRejected(
    {
      selection: { field: 'weird' },
      fields: {
        weird: {
          baseCost: 1,
          type: {
            kind: 'list',
            of: { kind: 'scalar' },
            lengthArgument: 'n',
            minLength: 0,
            maxLength: 10,
          },
        } as never,
      },
    },
    'INVALID_FIELD_DESCRIPTION',
  );
});

test('scalar field with sub-selections is rejected rather than under-priced', () => {
  const fields = baseFields();
  expectRejected(
    { selection: { field: 'name', children: [{ field: 'id' }] }, fields },
    'INVALID_SELECTION',
  );
});

test('a fragment spread carrying a field is rejected as malformed', () => {
  const fields = baseFields();
  expectRejected(
    {
      selection: { field: 'user', children: [{ field: 'name', fragment: 'X' }] },
      fragments: [{ name: 'X', children: [{ field: 'id' }] }],
      fields,
    },
    'INVALID_SELECTION',
  );
});
