/**
 * Conditions (`include` / `skip`) evaluated after variable binding.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admit } from '../src/index.ts';
import { baseFields, expectAdmitted, expectAuditable } from './helpers.ts';

test('include expands only when its variable equals the expected value', () => {
  const fields = baseFields();
  const request = {
    selection: {
      field: 'user',
      children: [
        { field: 'name', include: { variable: 'withName', equals: true } },
      ],
    },
    fields,
  } as const;

  const included = expectAdmitted({ ...request, variables: { withName: true } });
  // user 1 + name 2 = 3
  assert.equal(included.breakdown.totalExact, '3');

  const excluded = expectAdmitted({ ...request, variables: { withName: false } });
  // name suppressed: user alone = 1
  assert.equal(excluded.breakdown.totalExact, '1');
  assert.ok(excluded.breakdown.parameters.length === 0);
});

test('skip suppresses expansion only when its condition holds', () => {
  const fields = baseFields();
  const request = {
    selection: {
      field: 'user',
      children: [
        { field: 'bio', skip: { variable: 'hideBio', equals: true } },
      ],
    },
    fields,
  } as const;

  const skipped = expectAdmitted({ ...request, variables: { hideBio: true } });
  assert.equal(skipped.breakdown.totalExact, '1');

  const kept = expectAdmitted({ ...request, variables: { hideBio: false } });
  // user 1 + bio 3 = 4
  assert.equal(kept.breakdown.totalExact, '4');
});

test('an unbound condition variable suppresses include nodes', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [{ field: 'name', include: { variable: 'never', equals: true } }],
    },
    fields,
  });
  assert.equal(result.breakdown.totalExact, '1');
});

test('an unbound skip condition leaves the node expanded', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [{ field: 'name', skip: { variable: 'never', equals: true } }],
    },
    fields,
  });
  assert.equal(result.breakdown.totalExact, '3');
});

test('a suppressed list contributes no length parameter', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'friends',
      arguments: { first: 9 },
      include: { variable: 'expand', equals: true },
      children: [{ field: 'id' }],
    },
    fields,
    variables: { expand: false },
  });
  // friends suppressed entirely: the tree is empty.
  assert.equal(result.breakdown.totalExact, '0');
  assert.equal(result.breakdown.parameters.length, 0);
  expectAuditable(result.breakdown);
});

test('a suppressed node never triggers its own argument errors', () => {
  const fields = baseFields();
  // friends has no length and no default; if it were expanded this would
  // reject as MISSING_LIST_LENGTH. Because it is skipped, admission succeeds.
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        {
          field: 'friends',
          skip: { variable: 'omit', equals: true },
          children: [{ field: 'id' }],
        },
      ],
    },
    fields,
    variables: { omit: true },
  });
  assert.equal(result.breakdown.totalExact, '1');
});

test('condition filtering applies inside fragments', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: { field: 'user', children: [{ fragment: 'Details' }] },
    fragments: [
      {
        name: 'Details',
        children: [
          { field: 'id' },
          { field: 'bio', include: { variable: 'deep', equals: true } },
        ],
      },
    ],
    variables: { deep: false },
    fields,
  });
  // user 1 + id 1 = 2; bio suppressed.
  assert.equal(result.breakdown.totalExact, '2');
});

test('the same fragment spread under different bindings is planned per admission', () => {
  const fields = baseFields();
  const request = {
    selection: { field: 'user', children: [{ fragment: 'Extra' }] },
    fragments: [
      {
        name: 'Extra',
        children: [{ field: 'name', include: { variable: 'show', equals: true } }],
      },
    ],
    fields,
  } as const;

  const shown = expectAdmitted({ ...request, variables: { show: true } });
  assert.equal(shown.breakdown.totalExact, '3');

  const hidden = expectAdmitted({ ...request, variables: { show: false } });
  assert.equal(hidden.breakdown.totalExact, '1');
});
