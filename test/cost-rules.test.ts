/**
 * Pricing rules: scalar, object, and list.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admit } from '../src/index.ts';
import { baseFields, expectAdmitted, expectAuditable, stepByPath, subtotalOf } from './helpers.ts';

test('scalar cost is exactly its base cost', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: { field: 'name' },
    fields,
  });
  assert.equal(result.breakdown.totalExact, '2');
  const step = stepByPath(result.breakdown.steps, 'name');
  assert.equal(step.kind, 'scalar');
  assert.equal(subtotalOf(step), 2n);
  expectAuditable(result.breakdown);
});

test('object cost is base plus sub-selection cost', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [{ field: 'id' }, { field: 'name' }],
    },
    fields,
  });
  // user base 1 + (id 1 + name 2) = 4
  assert.equal(result.breakdown.totalExact, '4');
  const user = stepByPath(result.breakdown.steps, 'user');
  assert.equal(user.kind, 'object');
  assert.equal(user.baseCostExact, '1');
  assert.equal(user.childrenSubtotalExact, '3');
  assert.equal(user.subtotalExact, '4');
  expectAuditable(result.breakdown);
});

test('list cost is base plus length upper bound times sub-selection cost', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'friends',
      arguments: { first: 7 },
      children: [{ field: 'name' }],
    },
    fields,
  });
  // friends base 1 + 7 * (name 2) = 15
  assert.equal(result.breakdown.totalExact, '15');
  const friends = stepByPath(result.breakdown.steps, 'friends');
  assert.equal(friends.kind, 'list');
  assert.equal(friends.multiplierExact, '7');
  assert.equal(friends.baseCostExact, '1');
  assert.equal(friends.subtotalExact, '15');
  expectAuditable(result.breakdown);
});

test('list length comes from a bound variable', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'friends',
      arguments: { first: { $var: 'count' } },
      children: [{ field: 'id' }],
    },
    fields,
    variables: { count: 4 },
  });
  // friends 1 + 4 * (id 1) = 5
  assert.equal(result.breakdown.totalExact, '5');
  const step = stepByPath(result.breakdown.steps, 'friends');
  assert.equal(step.multiplierExact, '4');
  assert.equal(step.parameter?.argument, 'first');
  assert.equal(step.parameter?.variable, 'count');
  assert.equal(step.parameter?.value, 4);
  expectAuditable(result.breakdown);
});

test('list length falls back to the declared default', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'posts',
      children: [{ field: 'title' }],
    },
    fields,
  });
  // posts base 5 + default 10 * (title 1) = 15
  assert.equal(result.breakdown.totalExact, '15');
  const step = stepByPath(result.breakdown.steps, 'posts');
  assert.equal(step.multiplierExact, '10');
  assert.equal(step.parameter?.source, 'default');
  assert.equal(step.parameter?.value, 10);
  expectAuditable(result.breakdown);
});

test('an explicit argument overrides the declared default', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'posts',
      arguments: { first: 2 },
      children: [{ field: 'title' }],
    },
    fields,
  });
  assert.equal(result.breakdown.totalExact, '7');
  const step = stepByPath(result.breakdown.steps, 'posts');
  assert.equal(step.parameter?.source, 'argument');
  expectAuditable(result.breakdown);
});

test('nested lists multiply', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'friends',
      arguments: { first: 3 },
      children: [
        {
          field: 'friends',
          arguments: { first: 2 },
          children: [{ field: 'id' }],
        },
      ],
    },
    fields,
  });
  // outer 1 + 3 * (inner 1 + 2 * (id 1)) = 1 + 3*(1+2) = 10
  assert.equal(result.breakdown.totalExact, '10');
  expectAuditable(result.breakdown);
});

test('zero-length list costs only its base', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'friends',
      arguments: { first: 0 },
      children: [{ field: 'id' }],
    },
    fields,
  });
  assert.equal(result.breakdown.totalExact, '1');
  expectAuditable(result.breakdown);
});

test('object with no children costs only its base', () => {
  const fields = baseFields();
  const result = expectAdmitted({ selection: { field: 'user' }, fields });
  assert.equal(result.breakdown.totalExact, '1');
  expectAuditable(result.breakdown);
});

test('oversized totals stay exact and comparable', () => {
  const fields = {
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
    big: { baseCost: 1_000_000_007_000_003n, type: { kind: 'scalar' } },
  };

  const request = {
    selection: {
      field: 'bucket',
      arguments: { n: Number.MAX_SAFE_INTEGER },
      children: [{ field: 'big' }],
    },
    fields,
  } as const;

  const expected = BigInt(Number.MAX_SAFE_INTEGER) * 1_000_000_007_000_003n;
  assert.ok(expected > BigInt(Number.MAX_SAFE_INTEGER));

  const admitted = admit({ ...request, maxCost: expected });
  assert.equal(admitted.admitted, true);
  assert.ok(admitted.admitted);
  assert.equal(admitted.breakdown.totalExact, expected.toString(10));
  assert.equal(admitted.breakdown.exact, false);
  assert.equal(admitted.breakdown.total, Number.MAX_VALUE);
  expectAuditable(admitted.breakdown);

  // One below the exact total must reject — proof the comparison used exact
  // arithmetic rather than the saturated display value.
  const over = admit({ ...request, maxCost: expected - 1n });
  assert.equal(over.admitted, false);
  assert.ok(!over.admitted);
  assert.equal(over.rejection.code, 'COST_EXCEEDED');
  assert.equal(over.rejection.totalExact, expected.toString(10));
});
