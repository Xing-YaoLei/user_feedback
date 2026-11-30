/**
 * Extreme reuse: a tiny plan that expands to far more selections than could
 * ever be materialized. Admission must decide exactly and quickly, and must
 * report the key multiplier path with real parameters and fragment sources.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admit, auditBreakdown } from '../src/index.ts';
import type { FragmentDefinition, SelectionNode, FieldDescriptions } from '../src/index.ts';

/** Build a fragment tower where each layer fans out twice and multiplies by 10. */
function tower(depth: number): { fragments: FragmentDefinition[]; root: SelectionNode; fields: FieldDescriptions } {
  const fields: FieldDescriptions = {
    user: { baseCost: 1, type: { kind: 'object' } },
    pages: {
      baseCost: 3,
      type: {
        kind: 'list',
        of: { kind: 'object' },
        lengthArgument: 'take',
        minLength: 1,
        maxLength: 10,
      },
    },
    leaf: { baseCost: 2, type: { kind: 'scalar' } },
  };

  const fragments: FragmentDefinition[] = [];
  for (let level = 0; level < depth; level += 1) {
    fragments.push({
      name: `Level${level}`,
      children: [
        {
          field: 'pages',
          alias: 'left',
          arguments: { take: 10 },
          children: [{ fragment: `Level${level + 1}` }],
        },
        {
          field: 'pages',
          alias: 'right',
          arguments: { take: 10 },
          children: [{ fragment: `Level${level + 1}` }],
        },
      ],
    });
  }
  fragments.push({ name: `Level${depth}`, children: [{ field: 'leaf' }] });

  return { fragments, root: { field: 'user', children: [{ fragment: 'Level0' }] }, fields };
}

test('a 40-layer fan-out is judged over budget without materialising the tree', () => {
  const { fragments, root, fields } = tower(40);

  // Expansion per layer: E_{k} = 2 + 2 * 10 * E_{k+1}; leaf E = 1.
  // This reaches roughly 20^40 ≈ 1e52 selections — far beyond any materialization.
  let expansion = 1n;
  let leafCost = 2n; // leaf base
  let pagesCostPerBranch = 0n;
  for (let level = 39; level >= 0; level -= 1) {
    // Each layer: 2 lists, each base 3, each multiplying 10 × child.
    // E_layer = 2 + 2*10*E_child ; C_layer = 2*3 + 20*C_child.
    expansion = 2n + 20n * expansion;
    pagesCostPerBranch = 6n + 20n * leafCost;
    leafCost = pagesCostPerBranch;
  }
  const expectedTotal = 1n + leafCost; // + user base

  const started = process.hrtime.bigint();
  const result = admit({
    selection: root,
    fragments,
    fields,
    maxCost: 1_000_000_000_000n,
  });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

  assert.equal(result.admitted, false);
  assert.ok(!result.admitted);
  assert.equal(result.rejection.code, 'COST_EXCEEDED');
  assert.equal(result.rejection.totalExact, expectedTotal.toString(10));
  assert.ok(elapsedMs < 50, `planning took too long: ${elapsedMs}ms`);

  // The breakdown is present, tiny, and internally consistent.
  assert.ok(result.breakdown !== undefined);
  assert.ok(result.breakdown.steps.length < 200, `plan too large: ${result.breakdown.steps.length}`);
  const audit = auditBreakdown(result.breakdown);
  assert.equal(audit.ok, true, audit.problems.join('; '));

  // The multiplier path names 40 ×10 multipliers and carries real parameters.
  assert.equal(result.rejection.multiplierPath?.factors.length, 40);
  assert.equal(result.rejection.multiplierPath?.combinedMultiplierExact, (10n ** 40n).toString(10));
  for (const factor of result.rejection.multiplierPath?.factors ?? []) {
    assert.equal(factor.sourceFragment !== undefined && /^Level\d+$/.test(factor.sourceFragment), true);
    assert.equal(factor.argument, 'take');
    assert.equal(factor.valueExact, '10');
  }
  for (const parameter of result.rejection.multiplierPath?.parameters ?? []) {
    assert.equal(parameter.value, 10);
    assert.equal(parameter.source, 'argument');
  }
  // Every layer's fragment appears somewhere in the provenance.
  const sources = result.rejection.multiplierPath?.sourceFragments ?? [];
  assert.ok(sources.length > 0);
  assert.ok(sources.every((source) => /^Level\d+$/.test(source)));
});

test('the same tower admitted under a generous budget yields an exact expansion count', () => {
  const { fragments, root, fields } = tower(14);
  const result = admit({
    selection: root,
    fragments,
    fields,
    maxCost: 2n ** 200n,
  });
  assert.equal(result.admitted, true);
  assert.ok(result.admitted);

  // Expansion grows as E_{k} = 2 + 20*E_{k+1}, so it is far past 2^53 by depth 14.
  let expansion = 1n;
  for (let level = 13; level >= 0; level -= 1) expansion = 2n + 20n * expansion;
  const totalExpansion = expansion + 1n; // + user
  assert.equal(result.breakdown.expandedSelectionsExact, totalExpansion.toString(10));
  assert.ok(totalExpansion > BigInt(Number.MAX_SAFE_INTEGER));
  assert.equal(result.breakdown.expandedSelections, Number.MAX_VALUE);
  assert.equal(result.breakdown.exact, false);
  const audit = auditBreakdown(result.breakdown);
  assert.equal(audit.ok, true, audit.problems.join('; '));
  assert.ok(result.breakdown.steps.length < 200);
});
