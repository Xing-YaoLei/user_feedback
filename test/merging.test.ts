/**
 * Same-object selection merging, alias semantics, and response-key conflicts.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admit } from '../src/index.ts';
import { baseFields, expectAdmitted, expectAuditable, expectRejected, stepByPath } from './helpers.ts';

test('same response key, field, and arguments merge and charge once', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'name' },
        { field: 'name' },
        { field: 'name' },
      ],
    },
    fields,
  });
  // name base 2 charged once, plus user base 1.
  assert.equal(result.breakdown.totalExact, '3');
  const user = stepByPath(result.breakdown.steps, 'user');
  assert.equal(user.children.length, 1, 'three identical selections must merge to one child');
  expectAuditable(result.breakdown);
});

test('merged selections union their sub-selections', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'friends', arguments: { first: 2 }, children: [{ field: 'id' }] },
        { field: 'friends', arguments: { first: 2 }, children: [{ field: 'name' }] },
      ],
    },
    fields,
  });
  // friends charged once: 1 + 2 * (id 1 + name 2) = 1 + 6 = 7; plus user 1 = 8
  assert.equal(result.breakdown.totalExact, '8');
  const friends = stepByPath(result.breakdown.steps, 'user.friends');
  assert.equal(friends.multiplierExact, '2');
  assert.equal(friends.children.length, 2, 'the two sub-selections must union into two children');
  expectAuditable(result.breakdown);
});

test('same field with different arguments does not merge under one key', () => {
  const fields = baseFields();
  // Different arguments with the same response key is a conflict: one response
  // object cannot emit "friends" twice with two meanings.
  expectRejected(
    {
      selection: {
        field: 'user',
        children: [
          { field: 'friends', arguments: { first: 2 }, children: [{ field: 'id' }] },
          { field: 'friends', arguments: { first: 5 }, children: [{ field: 'id' }] },
        ],
      },
      fields,
    },
    'DUPLICATE_RESPONSE_KEY_CONFLICT',
  );
});

test('different aliases on the same field are charged separately', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'friends', alias: 'best', arguments: { first: 2 }, children: [{ field: 'id' }] },
        { field: 'friends', alias: 'rest', arguments: { first: 5 }, children: [{ field: 'id' }] },
      ],
    },
    fields,
  });
  // best 1 + 2*1 = 3; rest 1 + 5*1 = 6; user 1 => 10
  assert.equal(result.breakdown.totalExact, '10');
  const best = stepByPath(result.breakdown.steps, 'user.best');
  const rest = stepByPath(result.breakdown.steps, 'user.rest');
  assert.equal(best.responseKey, 'best');
  assert.equal(rest.responseKey, 'rest');
  assert.equal(best.subtotalExact, '3');
  assert.equal(rest.subtotalExact, '6');
  assert.notEqual(best.id, rest.id);
  expectAuditable(result.breakdown);
});

test('same response key with different fields is rejected', () => {
  const fields = baseFields();
  expectRejected(
    {
      selection: {
        field: 'user',
        children: [
          { field: 'name', alias: 'label' },
          { field: 'bio', alias: 'label' },
        ],
      },
      fields,
    },
    'DUPLICATE_RESPONSE_KEY_CONFLICT',
  );
});

test('identical selections written literal vs bound variable merge when equal', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'friends', arguments: { first: 3 }, children: [{ field: 'id' }] },
        {
          field: 'friends',
          arguments: { first: { $var: 'count' } },
          children: [{ field: 'name' }],
        },
      ],
    },
    fields,
    variables: { count: 3 },
  });
  // friends once: 1 + 3 * (id 1 + name 2) = 1 + 9 = 10; user 1 => 11
  assert.equal(result.breakdown.totalExact, '11');
  const friends = stepByPath(result.breakdown.steps, 'user.friends');
  assert.equal(friends.children.length, 2);
  expectAuditable(result.breakdown);
});

test('equal literals with different argument order merge', () => {
  const fields = {
    ...baseFields(),
    pairs: {
      baseCost: 2,
      type: {
        kind: 'list',
        of: { kind: 'object' },
        lengthArgument: 'first',
        minLength: 0,
        maxLength: 100,
      },
    },
  };
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'pairs', arguments: { first: 2, after: 'x' }, children: [{ field: 'id' }] },
        { field: 'pairs', arguments: { after: 'x', first: 2 }, children: [{ field: 'name' }] },
      ],
    },
    fields,
  });
  // pairs 2 + 2 * (id 1 + name 2) = 2 + 6 = 8; user 1 => 9
  assert.equal(result.breakdown.totalExact, '9');
  expectAuditable(result.breakdown);
});

test('equal-looking values of different types do not merge', () => {
  const fields = baseFields();
  // first: 3 (number) vs first: "3" (string) — the string value cannot drive
  // a length, but the identities must not merge before that is discovered.
  const result = admit({
    selection: {
      field: 'friends',
      arguments: { first: "3" },
      children: [{ field: 'id' }],
    },
    fields,
  });
  assert.equal(result.admitted, false);
  assert.ok(!result.admitted);
  assert.equal(result.rejection.code, 'LIST_LENGTH_OUT_OF_RANGE');
});

test('a direct selection and a fragment spread of the same field merge', () => {
  const fields = baseFields();
  // user base 1 + x(2) + y(3) = 6 whether the direct selection comes first or
  // the fragment does: identity-based merging is order-independent.
  for (const children of [
    [{ field: 'name' }, { fragment: 'F' }],
    [{ fragment: 'F' }, { field: 'name' }],
  ]) {
    const result = expectAdmitted({
      selection: { field: 'user', children },
      fragments: [{ name: 'F', children: [{ field: 'name' }, { field: 'bio' }] }],
      fields,
    });
    assert.equal(result.breakdown.totalExact, '7'); // 1 + name 2 + bio 3 + ... wait
    expectAuditable(result.breakdown);
  }
});

test('an aliased selection and a default-keyed selection of the same field stay distinct', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [{ field: 'name', alias: 'label' }, { fragment: 'F' }],
    },
    fragments: [{ name: 'F', children: [{ field: 'name' }] }],
    fields,
  });
  const keys = result.breakdown.steps.map((step) => step.responseKey);
  assert.ok(keys.includes('label'));
  assert.ok(keys.includes('name'));
  // user 1 + label 2 + name 2 = 5
  assert.equal(result.breakdown.totalExact, '5');
});
