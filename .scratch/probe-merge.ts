import { admit } from '../src/index.ts';

const fields = {
  user: { baseCost: 1, type: { kind: 'object' } },
  a: { baseCost: 1, type: { kind: 'object' } },
  b: { baseCost: 1, type: { kind: 'object' } },
  x: { baseCost: 1, type: { kind: 'scalar' } },
  y: { baseCost: 1, type: { kind: 'scalar' } },
} as const;

// Two aliased copies of `a`, each with a different child. They must NOT merge
// (different response keys), but their *shared* sub-child identity under a
// should be handled per-object.
const r = admit({
  selection: {
    field: 'user',
    children: [
      { field: 'a', alias: 'left', children: [{ field: 'x' }] },
      { field: 'a', alias: 'right', children: [{ field: 'x' }, { field: 'y' }] },
    ],
  },
  fields,
  maxCost: 100,
});
console.log(JSON.stringify(r.admitted ? r.breakdown.steps.map((s) => [s.path, s.field, s.subtotalExact, s.children.length]) : r.rejection, null, 2));

// Cross-check: merging the same child list under the same identity in one set.
const r2 = admit({
  selection: {
    field: 'user',
    children: [
      { field: 'a', children: [{ field: 'x' }, { field: 'x' }] },
    ],
  },
  fields,
});
console.log('r2', r2.admitted ? r2.breakdown.totalExact : r2.rejection);
