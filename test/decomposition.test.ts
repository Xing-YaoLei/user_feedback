/**
 * Decomposition reviewability, determinism, and adversarial plans.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  admit,
  auditBreakdown,
  type AdmissionRequest,
  type CostStep,
} from '../src/index.ts';
import { baseFields, expectAdmitted, expectAuditable, stepByPath, subtotalOf } from './helpers.ts';

/** Re-derive a step's subtotal from its own recorded fields and children. */
function reconstruct(breakdown: Parameters<typeof auditBreakdown>[0], id: string): bigint {
  const byId = new Map<string, CostStep>(breakdown.steps.map((step) => [step.id, step]));
  const step = byId.get(id);
  assert.ok(step !== undefined, `no step "${id}"`);
  let childrenSum = 0n;
  for (const child of step.children) childrenSum += reconstruct(breakdown, child);
  const base = BigInt(step.baseCostExact);
  const multiplier = BigInt(step.multiplierExact);
  switch (step.kind) {
    case 'root':
      return childrenSum;
    case 'scalar':
      return base;
    case 'object':
      return base + childrenSum;
    case 'list':
      return base + multiplier * childrenSum;
  }
}

test('the decomposition reconstructs the total from its own steps', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'name' },
        { field: 'friends', arguments: { first: 3 }, children: [{ field: 'id' }, { field: 'bio' }] },
        { field: 'posts', arguments: { first: 2 }, children: [{ field: 'title' }] },
      ],
    },
    fields,
  });
  const root = reconstruct(result.breakdown, result.breakdown.rootId);
  assert.equal(root, BigInt(result.breakdown.totalExact));
  expectAuditable(result.breakdown);
});

test('every step exposes the factors and evidence needed to re-check it', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'friends', arguments: { first: { $var: 'take' } }, children: [{ field: 'id' }] },
      ],
    },
    fields,
    variables: { take: 4 },
  });
  for (const step of result.breakdown.steps) {
    assert.ok(step.factors.length >= 1, `step "${step.id}" has no factors`);
    // The first factor of every real step is its base charge, and it agrees
    // with the recorded base cost.
    assert.equal(step.factors[0].kind, step.kind === 'root' ? 'root' : 'base');
    if (step.kind !== 'root') {
      assert.equal(step.factors[0].valueExact, step.baseCostExact);
    }
  }
  const friends = stepByPath(result.breakdown.steps, 'user.friends');
  assert.equal(friends.parameter?.argument, 'first');
  assert.equal(friends.parameter?.variable, 'take');
  assert.equal(friends.parameter?.value, 4);
  assert.equal(friends.factors.length, 2); // base + length
  assert.equal(friends.parameter?.source, 'argument');
});

test('the breakdown lists every length parameter that actually participated', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'friends', alias: 'close', arguments: { first: 2 }, children: [{ field: 'id' }] },
        {
          field: 'friends',
          alias: 'distant',
          arguments: { first: { $var: 'far' } },
          children: [{ field: 'name' }],
        },
      ],
    },
    fields,
    variables: { far: 5 },
  });
  assert.equal(result.breakdown.parameters.length, 2);
  const values = result.breakdown.parameters.map((parameter) => parameter.value);
  assert.deepEqual(values.sort((a, b) => Number(a) - Number(b)), [2, 5]);
});

test('admission is deterministic for the same request', () => {
  const fields = baseFields();
  const make = (): AdmissionRequest => ({
    selection: {
      field: 'user',
      children: [
        { field: 'friends', arguments: { first: 3 }, children: [{ field: 'id' }] },
        { field: 'friends', arguments: { first: 3 }, children: [{ field: 'name' }] },
      ],
    },
    fields,
    maxCost: 100,
  });
  const first = admit(make());
  const second = admit(make());
  assert.deepEqual(first, second);
});

test('a wide sibling set is priced as the sum of its children', () => {
  const fields = baseFields();
  const children = Array.from({ length: 50 }, (_, index) => ({
    field: 'name',
    alias: `name${index}`,
  }));
  const result = expectAdmitted({ selection: { field: 'user', children }, fields });
  // user 1 + 50 * name 2 = 101.
  assert.equal(result.breakdown.totalExact, '101');
  assert.equal(result.breakdown.steps.length, 52); // root + user + 50 names
  expectAuditable(result.breakdown);
});

test('deep structural nesting is priced without stack overflow', () => {
  // 200 nested single-element lists. Each contributes base 1 and ×1, so the
  // total is 200. This exercises recursion depth over structure rather than
  // reuse.
  const fields = {
    nest: {
      baseCost: 1,
      type: {
        kind: 'list',
        of: { kind: 'object' },
        lengthArgument: 'n',
        minLength: 1,
        maxLength: 1,
      },
    },
    leaf: { baseCost: 0, type: { kind: 'scalar' } },
  };
  let selection: SelectionNode = { field: 'leaf' };
  for (let depth = 0; depth < 200; depth += 1) {
    selection = { field: 'nest', arguments: { n: 1 }, children: [selection] };
  }
  const result = expectAdmitted({ selection, fields });
  assert.equal(result.breakdown.totalExact, '200');
});

test('a fragment reused by distinct aliases is priced per occurrence, exactly', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'name', alias: 'a' },
        { field: 'friends', alias: 'f1', arguments: { first: 2 }, children: [{ field: 'id' }] },
        { field: 'friends', alias: 'f2', arguments: { first: 3 }, children: [{ field: 'id' }] },
      ],
    },
    fields,
  });
  // user 1 + name(a) 2 + f1(1+2*1=3) + f2(1+3*1=4) = 10
  assert.equal(result.breakdown.totalExact, '10');
  expectAuditable(result.breakdown);
});

test('the dominant chain points at the branch that drives the total', () => {
  const fields = baseFields();
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'id' },
        { field: 'friends', alias: 'many', arguments: { first: 90 }, children: [{ field: 'bio' }] },
      ],
    },
    fields,
    maxCost: 10_000,
  });
  // The dominant path should end at the bio selection (90 × 3), not at id.
  const chain = result.breakdown.dominant;
  assert.equal(chain.stepIds.at(-1), stepByPath(result.breakdown.steps, 'user.many.bio').id);
  assert.equal(chain.factors.length, 1);
  assert.equal(chain.factors[0].valueExact, '90');
  assert.ok(subtotalOf(stepByPath(result.breakdown.steps, 'user.many')) > 100n);
});

test('interleaving independent admissions cannot leak state', () => {
  const fields = baseFields();
  const first = admit({
    selection: { field: 'friends', arguments: { first: 2 }, children: [{ field: 'id' }] },
    fields,
    maxCost: 100,
  });
  const second = admit({
    selection: { field: 'friends', arguments: { first: 40 }, children: [{ field: 'bio' }] },
    fields,
    maxCost: 100,
  });
  // First: 1 + 2*1 = 3. Second: 1 + 40*3 = 121 > 100.
  assert.equal(first.admitted, true);
  assert.ok(first.admitted);
  assert.equal(first.breakdown.totalExact, '3');
  assert.equal(second.admitted, false);
  assert.ok(!second.admitted);
  assert.equal(second.rejection.code, 'COST_EXCEEDED');
  assert.equal(second.rejection.totalExact, '121');
});

test('a crash-shaped invalid request becomes a structured rejection, not a throw', () => {
  const invalid = [
    null,
    {},
    { selection: { field: 'x' }, fields: { x: { baseCost: 1 } } },
    { selection: { field: 'x' }, fields: { x: { baseCost: 1, type: null } } },
    { selection: { field: 'x' }, fields: { x: { baseCost: 1, type: { kind: 'bogus' } } } },
    { selection: { field: 'x' }, fields: { x: { baseCost: 1, type: { kind: 'list' } } } },
    { selection: { field: 'x', children: [{ fragment: '' }] }, fields: {} },
    { selection: { field: 'x' }, fragments: [{ name: 'X', children: null }], fields: {} },
  ];
  for (const request of invalid) {
    let result;
    assert.doesNotThrow(() => {
      result = admit(request as never);
    });
    assert.equal(result!.admitted, false, `request should reject: ${JSON.stringify(request)}`);
  }
});

test('an empty selection set is admissible at zero cost', () => {
  // Selecting nothing consumes no aggregation budget; this is a legitimate
  // (if useless) query, not a crash.
  const result = expectAdmitted({ selection: {}, fields: baseFields() });
  assert.equal(result.breakdown.totalExact, '0');
  assert.equal(result.breakdown.steps.length, 1); // the synthetic root
  expectAuditable(result.breakdown);
});
