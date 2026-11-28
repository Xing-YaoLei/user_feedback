import { admit } from '../src/index.ts';

const fields = {
  user: { baseCost: 1, type: { kind: 'object' } },
  x: { baseCost: 2, type: { kind: 'scalar' } },
  y: { baseCost: 3, type: { kind: 'scalar' } },
} as const;

// Direct x plus a fragment that also selects x: same object, same response key,
// same field, no arguments -> must merge and charge once (2), not 4.
const r = admit({
  selection: {
    field: 'user',
    children: [{ field: 'x' }, { fragment: 'F' }],
  },
  fragments: [{ name: 'F', children: [{ field: 'x' }, { field: 'y' }] }],
  fields,
});
console.log('permuted', r.admitted ? r.breakdown.totalExact : r.rejection.code);

// Order swapped: fragment first, direct x second. Same answer.
const r2 = admit({
  selection: {
    field: 'user',
    children: [{ fragment: 'F' }, { field: 'x' }],
  },
  fragments: [{ name: 'F', children: [{ field: 'x' }, { field: 'y' }] }],
  fields,
});
console.log('swapped', r2.admitted ? r2.breakdown.totalExact : r2.rejection.code);

// Conflict across sources: direct y under alias k, fragment selects y under alias k too
// but wait that's same identity - merges. Instead: direct x as alias 'k' vs fragment x under its own key 'x' -> different response keys, both kept.
const r3 = admit({
  selection: {
    field: 'user',
    children: [{ field: 'x', alias: 'k' }, { fragment: 'F' }],
  },
  fragments: [{ name: 'F', children: [{ field: 'x' }] }],
  fields,
});
console.log('aliased-vs-default', r3.admitted ? r3.breakdown.steps.map((s) => s.responseKey) : r3.rejection.code);
