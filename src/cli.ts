/**
 * Demo entry point.
 *
 * Runs a single admission against locally defined synthetic data and prints the
 * result plus the audit verdict. This is a convenience harness, not part of the
 * library contract; import `admit` from `src/index.ts` for real use.
 *
 * Usage: npm start
 */

import { admit, auditBreakdown, type AdmissionRequest } from './index.ts';

const fields = {
  viewer: { baseCost: 1, type: { kind: 'object' } },
  name: { baseCost: 2, type: { kind: 'scalar' } },
  friends: {
    baseCost: 1,
    type: {
      kind: 'list' as const,
      of: { kind: 'object' as const },
      lengthArgument: 'first',
      defaultLength: 10,
      minLength: 0,
      maxLength: 100,
    },
  },
} as const;

const request: AdmissionRequest = {
  selection: {
    field: 'viewer',
    children: [
      { field: 'name' },
      {
        field: 'friends',
        arguments: { first: { $var: 'take' } },
        children: [{ field: 'name' }],
      },
    ],
  },
  fragments: [],
  variables: { take: 4 },
  fields,
  maxCost: 50,
};

const result = admit(request);
console.log(JSON.stringify(result, null, 2));
if (result.breakdown !== undefined) {
  const audit = auditBreakdown(result.breakdown);
  console.log(`\naudit: ${audit.ok ? 'ok' : audit.problems.join('; ')}`);
}
