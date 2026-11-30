/**
 * Shared fixtures and assertion helpers for the admission tests.
 *
 * Everything here is local synthetic data: no external service is contacted.
 */

import assert from 'node:assert/strict';
import {
  admit,
  auditBreakdown,
  type AdmissionRequest,
  type AdmissionResult,
  type CostStep,
  type FieldDescriptions,
} from '../src/index.ts';

/** A small service schema used across tests. */
export function baseFields(): FieldDescriptions {
  return {
    viewer: { baseCost: 1, type: { kind: 'object' } },
    user: { baseCost: 1, type: { kind: 'object' } },
    id: { baseCost: 1, type: { kind: 'scalar' } },
    name: { baseCost: 2, type: { kind: 'scalar' } },
    bio: { baseCost: 3, type: { kind: 'scalar' } },
    friends: {
      baseCost: 1,
      type: {
        kind: 'list',
        of: { kind: 'object' },
        lengthArgument: 'first',
        minLength: 0,
        maxLength: 100,
      },
    },
    posts: {
      baseCost: 5,
      type: {
        kind: 'list',
        of: { kind: 'object' },
        lengthArgument: 'first',
        defaultLength: 10,
        minLength: 0,
        maxLength: 50,
      },
    },
    title: { baseCost: 1, type: { kind: 'scalar' } },
    body: { baseCost: 4, type: { kind: 'scalar' } },
  };
}

/** Admit, asserting success, and return the breakdown. */
export function expectAdmitted(request: AdmissionRequest): AdmissionResult & { admitted: true } {
  const result = admit(request);
  assert.equal(result.admitted, true, `expected admission to succeed: ${JSON.stringify(result)}`);
  return result as AdmissionResult & { admitted: true };
}

/** Admit, asserting rejection with a specific code. */
export function expectRejected(
  request: AdmissionRequest,
  code: string,
): Extract<AdmissionResult, { admitted: false }> {
  const result = admit(request);
  assert.equal(result.admitted, false, `expected rejection "${code}" but admission succeeded`);
  const rejected = result as Extract<AdmissionResult, { admitted: false }>;
  assert.equal(rejected.rejection.code, code, JSON.stringify(rejected.rejection, null, 2));
  return rejected;
}

/** Assert the decomposition reconstructs to itself and the total is exact. */
export function expectAuditable(breakdown: Parameters<typeof auditBreakdown>[0]): void {
  const audit = auditBreakdown(breakdown);
  assert.equal(audit.ok, true, `breakdown did not audit: ${audit.problems.join('; ')}`);
}

/** Find a step by response-key path. */
export function stepByPath(steps: readonly CostStep[], path: string): CostStep {
  const step = steps.find((candidate) => candidate.path === path);
  assert.ok(step !== undefined, `no cost step at path "${path}"`);
  return step;
}

/** Read a step's exact subtotal as a bigint. */
export function subtotalOf(step: CostStep): bigint {
  return BigInt(step.subtotalExact);
}
