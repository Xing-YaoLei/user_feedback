/**
 * Demo entry point.
 *
 * Runs a single admission against locally defined synthetic data and prints the
 * result plus the audit verdicts. This is a convenience harness, not part of the
 * library contract; import `admit` from `src/index.ts` for real use.
 *
 * Usage: npm start
 */

import { admit, auditBreakdown, auditServiceCosts, type AdmissionRequest } from './index.ts';

const fields = {
  viewer: { baseCost: 1, service: 'profile', type: { kind: 'object' } },
  name: { baseCost: 2, service: 'profile', type: { kind: 'scalar' } },
  avatar: { baseCost: 6, service: 'media', type: { kind: 'scalar' } },
  friends: {
    baseCost: 1,
    service: 'profile',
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
      { field: 'avatar' },
      {
        field: 'friends',
        arguments: { first: { $var: 'take' } },
        children: [{ field: 'name' }, { field: 'avatar' }],
      },
    ],
  },
  fragments: [],
  variables: { take: 4 },
  fields,
  // The overall total fits this budget, but media alone reads
  // avatar 6 + 4 * avatar 6 = 30, past its own cap of 20.
  maxCost: 100,
  serviceBudgets: { profile: 100, media: 20 },
};

const result = admit(request);
console.log(JSON.stringify(result, null, 2));
if (result.breakdown !== undefined) {
  const audit = auditBreakdown(result.breakdown);
  console.log(`\naudit: ${audit.ok ? 'ok' : audit.problems.join('; ')}`);
  const serviceAudit = auditServiceCosts(result.breakdown);
  console.log(`service audit: ${serviceAudit.ok ? 'ok' : serviceAudit.problems.join('; ')}`);
}
