/**
 * Fragments: reuse accounting, unknown names, cycles, and provenance.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admit } from '../src/index.ts';
import type { SelectionNode } from '../src/index.ts';
import { baseFields, expectAdmitted, expectAuditable, expectRejected, stepByPath } from './helpers.ts';

test('a fragment spread is expanded inline and charged at its use site', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: { field: 'user', children: [{ fragment: 'Name' }] },
    fragments: [{ name: 'Name', children: [{ field: 'name' }] }],
    fields,
  });
  // user 1 + name 2 = 3
  assert.equal(result.breakdown.totalExact, '3');
  const name = stepByPath(result.breakdown.steps, 'user.name');
  assert.deepEqual(name.sourceFragments, ['Name']);
});

test('the same fragment spread twice in one selection set is charged once', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [{ fragment: 'Ident' }, { fragment: 'Ident' }],
    },
    fragments: [{ name: 'Ident', children: [{ field: 'id' }] }],
    fields,
  });
  // The two spreads select the identical field id; they merge, so:
  // user 1 + id 1 = 2
  assert.equal(result.breakdown.totalExact, '2');
  expectAuditable(result.breakdown);
});

test('the same fragment spread under two different lists is charged at each site', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'friends', alias: 'a', arguments: { first: 2 }, children: [{ fragment: 'Ident' }] },
        { field: 'friends', alias: 'b', arguments: { first: 3 }, children: [{ fragment: 'Ident' }] },
      ],
    },
    fragments: [{ name: 'Ident', children: [{ field: 'id' }] }],
    fields,
  });
  // user 1 + a(1 + 2*1) + b(1 + 3*1) = 1 + 3 + 4 = 8
  assert.equal(result.breakdown.totalExact, '8');
});

test('repeated spreads of one fragment in a selection set collapse, not double-charge', () => {
  // Three spreads of the same body select the identical field, so they merge
  // into one selection and are charged once. Larger counts behave the same.
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [{ fragment: 'Ident' }, { fragment: 'Ident' }, { fragment: 'Ident' }],
    },
    fragments: [{ name: 'Ident', children: [{ field: 'id' }] }],
    fields,
  });
  // user 1 + id 1 = 2, not 4.
  assert.equal(result.breakdown.totalExact, '2');
  assert.equal(result.breakdown.steps.length, 3); // root, user, id
  expectAuditable(result.breakdown);
});

test('aliased reuse under nested lists creates a huge logical expansion from a tiny plan', () => {
  // Each layer spreads the SAME next-layer body under two differently aliased
  // lists of length two. The body is planned once (shared), but every parent
  // occurrence multiplies, so the response tree grows 4x per layer while the
  // plan grows by only three nodes.
  const fields = {
    user: { baseCost: 1, type: { kind: 'object' } },
    friends: {
      baseCost: 2,
      type: {
        kind: 'list',
        of: { kind: 'object' },
        lengthArgument: 'first',
        minLength: 0,
        maxLength: 2,
      },
    },
    id: { baseCost: 1, type: { kind: 'scalar' } },
  };

  const DEPTH = 20;
  const fragments: { name: string; children: SelectionNode[] }[] = [];
  for (let k = 0; k < DEPTH; k += 1) {
    fragments.push({
      name: `L${k}`,
      children: [
        { field: 'friends', alias: 'a', arguments: { first: 2 }, children: [{ fragment: `L${k + 1}` }] },
        { field: 'friends', alias: 'b', arguments: { first: 2 }, children: [{ fragment: `L${k + 1}` }] },
      ],
    });
  }
  fragments.push({ name: `L${DEPTH}`, children: [{ field: 'id' }] });

  // Expansion recursion: E_k = 2 + 4 * E_{k+1}, with E_DEPTH = 1.
  let expectedExpansion = 1n;
  for (let k = DEPTH - 1; k >= 0; k -= 1) expectedExpansion = 2n + 4n * expectedExpansion;
  // Cost recursion: C_k = 2 * base(friends) + 4 * C_{k+1}, with C_DEPTH = 1.
  let expectedCost = 1n;
  for (let k = DEPTH - 1; k >= 0; k -= 1) expectedCost = 4n + 4n * expectedCost;
  const totalExpected = expectedCost + 1n; // + user base

  const result = admit({
    selection: { field: 'user', children: [{ fragment: 'L0' }] },
    fragments,
    fields,
    maxCost: 1_000_000n,
  });
  assert.equal(result.admitted, false);
  assert.ok(!result.admitted);
  assert.equal(result.rejection.code, 'COST_EXCEEDED');
  assert.equal(result.rejection.totalExact, totalExpected.toString(10));
  assert.ok(totalExpected > 1_000_000n);
  // The plan is tiny; only the logical expansion is huge.
  assert.ok(result.breakdown !== undefined);
  assert.equal(result.breakdown.expandedSelectionsExact, (expectedExpansion + 1n).toString(10));
  assert.ok(result.breakdown.steps.length < 100, `plan too large: ${result.breakdown.steps.length}`);
  // The multiplier path explains the blow-up: 20 layers of ×2.
  assert.equal(result.rejection.multiplierPath?.factors.length, DEPTH);
  for (const factor of result.rejection.multiplierPath?.factors ?? []) {
    assert.equal(factor.kind, 'length');
    assert.equal(factor.valueExact, '2');
    assert.equal(factor.argument, 'first');
  }
  // The combined multiplier is the product of all 20 layers' ×2, i.e. 2^20.
  assert.equal(result.rejection.multiplierPath?.combinedMultiplierExact, (2n ** 20n).toString(10));
  // Provenance is preserved somewhere on the path.
  assert.ok((result.rejection.multiplierPath?.sourceFragments.length ?? 0) > 0);
});


test('unknown fragments are rejected at plan time', () => {
  const fields = baseFields();
  const rejection = expectRejected(
    {
      selection: { field: 'user', children: [{ fragment: 'Missing' }] },
      fields,
    },
    'UNKNOWN_FRAGMENT',
  );
  assert.deepEqual(rejection.rejection.fragments, ['Missing']);
});

test('a direct fragment cycle is rejected at plan time', () => {
  const fields = baseFields();
  const rejection = expectRejected(
    {
      selection: { field: 'user', children: [{ fragment: 'A' }] },
      fragments: [{ name: 'A', children: [{ fragment: 'A' }] }],
      fields,
    },
    'FRAGMENT_CYCLE',
  );
  assert.ok(rejection.rejection.fragments?.includes('A'));
});

test('an indirect fragment cycle is rejected at plan time', () => {
  const fields = baseFields();
  const rejection = expectRejected(
    {
      selection: { field: 'user', children: [{ fragment: 'A' }] },
      fragments: [
        { name: 'A', children: [{ fragment: 'B' }] },
        { name: 'B', children: [{ fragment: 'C' }] },
        { name: 'C', children: [{ fragment: 'A' }] },
      ],
      fields,
    },
    'FRAGMENT_CYCLE',
  );
  assert.deepEqual(rejection.rejection.fragments, ['A', 'B', 'C', 'A']);
});

test('a cycle that is skipped by conditions is never expanded', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: { field: 'user', children: [{ fragment: 'A' }] },
    fragments: [
      {
        name: 'A',
        children: [
          { field: 'id' },
          { fragment: 'A', skip: { variable: 'loop', equals: true } },
        ],
      },
    ],
    variables: { loop: true },
    fields,
  });
  // user 1 + id 1 = 2
  assert.equal(result.breakdown.totalExact, '2');
});

test('cost decomposition keeps the fragment source for each contributing node', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: { field: 'user', children: [{ fragment: 'Profile' }] },
    fragments: [
      {
        name: 'Profile',
        children: [
          { field: 'name' },
          { field: 'friends', arguments: { first: 4 }, children: [{ field: 'id' }] },
        ],
      },
    ],
    fields,
  });
  const name = stepByPath(result.breakdown.steps, 'user.name');
  const friends = stepByPath(result.breakdown.steps, 'user.friends');
  assert.deepEqual(name.sourceFragments, ['Profile']);
  assert.deepEqual(friends.sourceFragments, ['Profile']);
  assert.equal(friends.parameter?.sourceFragment, 'Profile');
  expectAuditable(result.breakdown);
});
