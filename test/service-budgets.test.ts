/**
 * Per-downstream-service worst-case accounting and service budgets.
 *
 * The request-wide total can fit while one downstream service alone reads too
 * much. These tests cover:
 * - service ownership on field descriptions and per-service budgets;
 * - accounting over the *merged* execution DAG (a shared fragment that merges
 *   with a direct hit counts once; reuse under distinct lists is weighted per
 *   occurrence with the same list lengths as the total);
 * - exact integer reconciliation against the request-wide total;
 * - a rejection that names the over-limit service and the offending selection
 *   item, while the total stays within its own budget;
 * - interleaved admissions and crash-shaped inputs staying total.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admit, auditBreakdown, auditServiceCosts } from '../src/index.ts';
import type {
  AdmissionRequest,
  FieldDescriptions,
  ServiceCost,
} from '../src/index.ts';
import { expectAdmitted, expectAuditable, expectRejected } from './helpers.ts';

/**
 * Two downstream services plus unattributed fields:
 * - profile: user, id, name, friends (and its list length)
 * - media:   avatar
 * - unattributed: posts, title
 */
function serviceFields(): FieldDescriptions {
  return {
    user: { baseCost: 1, service: 'profile', type: { kind: 'object' } },
    id: { baseCost: 1, service: 'profile', type: { kind: 'scalar' } },
    name: { baseCost: 2, service: 'profile', type: { kind: 'scalar' } },
    avatar: { baseCost: 4, service: 'media', type: { kind: 'scalar' } },
    friends: {
      baseCost: 1,
      service: 'profile',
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
  };
}

function serviceNamed(result: ReturnType<typeof admit>, service: string): ServiceCost {
  assert.ok(result.admitted);
  const found = result.breakdown.serviceCosts.services.find((entry) => entry.service === service);
  assert.ok(found !== undefined, `no accounting for service "${service}"`);
  return found!;
}

test('per-service costs reconcile exactly with the request-wide total', () => {
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'id' },
        { field: 'name' },
        { field: 'avatar' },
        {
          field: 'friends',
          arguments: { first: 4 },
          children: [{ field: 'id' }, { field: 'name' }, { field: 'avatar' }],
        },
        { field: 'posts', arguments: { first: 2 }, children: [{ field: 'title' }] },
      ],
    },
    fields: serviceFields(),
  });

  // user 1 + id 1 + name 2 + avatar 4
  // friends 1 + 4*(id 1 + name 2 + avatar 4) = 1 + 28 = 29
  // posts 5 + 2*title 1 = 7
  // total = 1 + 1 + 2 + 4 + 29 + 7 = 44
  assert.equal(result.breakdown.totalExact, '44');

  const profile = serviceNamed(result, 'profile');
  const media = serviceNamed(result, 'media');
  // profile: user 1 + id 1 + name 2 + friends 1 + 4*(id 1 + name 2) = 17
  assert.equal(profile.totalExact, '17');
  // media: avatar 4 + 4*avatar 4 = 20
  assert.equal(media.totalExact, '20');
  // unattributed: posts 5 + 2*title 1 = 7
  assert.equal(result.breakdown.serviceCosts.unattributed.totalExact, '7');

  const reconciled =
    BigInt(profile.totalExact) +
    BigInt(media.totalExact) +
    BigInt(result.breakdown.serviceCosts.unattributed.totalExact);
  assert.equal(reconciled, BigInt(result.breakdown.totalExact));

  expectAuditable(result.breakdown);
  const serviceAudit = auditServiceCosts(result.breakdown);
  assert.equal(serviceAudit.ok, true, serviceAudit.problems.join('; '));
});

test('a merged fragment hit and a direct hit on one item count once per service', () => {
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        {
          field: 'friends',
          arguments: { first: 4 },
          children: [
            // Direct avatar plus a fragment body selecting avatar twice: under
            // one object all three collapse into a single execution item.
            { field: 'avatar' },
            { fragment: 'Media' },
          ],
        },
      ],
    },
    fragments: [{ name: 'Media', children: [{ field: 'avatar' }, { field: 'avatar' }] }],
    fields: serviceFields(),
  });

  const media = serviceNamed(result, 'media');
  // One avatar item under friends, read 4 times: 4 * 4 = 16. The top-level
  // user/friends bases belong to profile; no media item is double-counted.
  assert.equal(media.items.length, 1);
  const item = media.items[0]!;
  assert.equal(item.path, 'user.friends.avatar');
  assert.equal(item.occurrenceWeightExact, '4');
  assert.equal(item.contributionExact, '16');
  assert.equal(media.totalExact, '16');

  // The merged step itself carries a single occurrence edge with weight 4.
  const step = result.breakdown.steps.find((candidate) => candidate.path === 'user.friends.avatar');
  assert.ok(step !== undefined);
  assert.equal(step!.occurrences, 1);
  assert.equal(step!.occurrenceWeightExact, '4');

  // Order independence: fragment first, direct selection second.
  const swapped = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        {
          field: 'friends',
          arguments: { first: 4 },
          children: [{ fragment: 'Media' }, { field: 'avatar' }],
        },
      ],
    },
    fragments: [{ name: 'Media', children: [{ field: 'avatar' }, { field: 'avatar' }] }],
    fields: serviceFields(),
  });
  assert.equal(swapped.breakdown.totalExact, result.breakdown.totalExact);
  assert.equal(
    serviceNamed(swapped, 'media').totalExact,
    media.totalExact,
  );
  expectAuditable(swapped.breakdown);
  assert.equal(auditServiceCosts(swapped.breakdown).ok, true);
});

test('a shared fragment under two distinct lists is weighted per occurrence', () => {
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'friends', alias: 'a', arguments: { first: 2 }, children: [{ fragment: 'Media' }] },
        { field: 'friends', alias: 'b', arguments: { first: 3 }, children: [{ fragment: 'Media' }] },
      ],
    },
    fragments: [{ name: 'Media', children: [{ field: 'avatar' }] }],
    fields: serviceFields(),
  });

  // a: profile base 1 + 2 * media avatar 4 = 9; b: 1 + 3 * 4 = 13; user 1.
  assert.equal(result.breakdown.totalExact, '23');
  const media = serviceNamed(result, 'media');
  // The fragment body is one shared planned node reached from two list edges:
  // weight 2 + 3 = 5 reads, contribution 5 * 4 = 20.
  assert.equal(media.items.length, 1);
  assert.equal(media.items[0]!.occurrenceWeightExact, '5');
  assert.equal(media.totalExact, '20');
  const profile = serviceNamed(result, 'profile');
  // user 1 + the two friends bases 1 + 1 = 3.
  assert.equal(profile.totalExact, '3');
  const sharedStep = result.breakdown.steps.find(
    (candidate) => candidate.path === 'user.a.avatar',
  );
  assert.ok(sharedStep !== undefined);
  assert.equal(sharedStep!.shared, true);
  assert.equal(sharedStep!.occurrences, 2);
  expectAuditable(result.breakdown);
  assert.equal(auditServiceCosts(result.breakdown).ok, true);
});

test('total within the overall budget but one service over is rejected, naming service and item', () => {
  const request: AdmissionRequest = {
    selection: {
      field: 'user',
      children: [
        { field: 'id' },
        { field: 'name' },
        { field: 'avatar' },
        {
          field: 'friends',
          arguments: { first: 4 },
          children: [{ field: 'id' }, { field: 'name' }, { field: 'avatar' }],
        },
        { field: 'posts', arguments: { first: 2 }, children: [{ field: 'title' }] },
      ],
    },
    fields: serviceFields(),
    // Overall total is 44: a generous total budget admits it.
    maxCost: 100,
    // profile alone costs 17; cap it below that while media (20) fits its cap.
    serviceBudgets: { profile: 10, media: 100 },
  };

  const rejected = expectRejected(request, 'SERVICE_BUDGET_EXCEEDED');
  assert.equal(rejected.rejection.service, 'profile');
  assert.equal(rejected.rejection.serviceCostExact, '17');
  assert.equal(rejected.rejection.serviceBudgetExact, '10');
  assert.equal(rejected.rejection.serviceBudget, 10);

  // The rejection points at the concrete selection item that drove the
  // overrun: friends.name contributes 4 reads * base 2 = 8, the largest
  // profile item.
  assert.ok(rejected.rejection.serviceItem !== undefined);
  assert.equal(rejected.rejection.serviceItem.path, 'user.friends.name');
  assert.equal(rejected.rejection.serviceItem.field, 'name');
  assert.equal(rejected.rejection.serviceItem.contributionExact, '8');
  assert.match(rejected.rejection.message, /profile/);
  assert.match(rejected.rejection.message, /user\.friends\.name/);

  // The reviewable decomposition survived and still audits both ways.
  assert.ok(rejected.breakdown !== undefined);
  expectAuditable(rejected.breakdown!);
  assert.equal(auditServiceCosts(rejected.breakdown!).ok, true);
});

test('a service budget equal to the service cost admits (inclusive boundary)', () => {
  const request: AdmissionRequest = {
    selection: {
      field: 'user',
      children: [
        { field: 'friends', arguments: { first: 4 }, children: [{ field: 'avatar' }] },
      ],
    },
    fields: serviceFields(),
    // friends 1 + 4*avatar 4 = 17, plus user 1 = 18. profile = 2, media = 16.
    serviceBudgets: { profile: 2n, media: 16n },
  };
  const result = expectAdmitted(request);
  assert.equal(result.breakdown.totalExact, '18');
  assert.equal(serviceNamed(result, 'profile').totalExact, '2');
  assert.equal(serviceNamed(result, 'media').totalExact, '16');
});

test('service budgets work without an overall maxCost, and vice versa', () => {
  const selection = {
    field: 'user',
    children: [
      { field: 'friends', arguments: { first: 4 }, children: [{ field: 'avatar' }] },
    ],
  } as const;

  // Only a service budget: media 16 > 15 rejects even with no maxCost.
  const serviceOnly = admit({ selection, fields: serviceFields(), serviceBudgets: { media: 15 } });
  assert.equal(serviceOnly.admitted, false);
  assert.ok(!serviceOnly.admitted);
  assert.equal(serviceOnly.rejection.code, 'SERVICE_BUDGET_EXCEEDED');
  assert.equal(serviceOnly.maxCost, undefined);

  // Only an overall budget: the original entry point behaves exactly as before.
  const totalOnly = admit({ selection, fields: serviceFields(), maxCost: 18 });
  assert.equal(totalOnly.admitted, true);
  assert.ok(totalOnly.admitted);
  assert.equal(totalOnly.breakdown.totalExact, '18');

  const totalOver = admit({ selection, fields: serviceFields(), maxCost: 17 });
  assert.equal(totalOver.admitted, false);
  assert.ok(!totalOver.admitted);
  assert.equal(totalOver.rejection.code, 'COST_EXCEEDED');
});

test('a budget for a service absent from the plan is a zero-cost admission', () => {
  const result = expectAdmitted({
    selection: { field: 'user', children: [{ field: 'id' }] },
    fields: serviceFields(),
    serviceBudgets: { media: 0, profile: 2 },
  });
  assert.equal(result.breakdown.totalExact, '2');
  assert.equal(result.breakdown.serviceCosts.services.length, 1);
});

test('invalid per-service budgets are rejected rather than dropped', () => {
  const request: AdmissionRequest = {
    selection: { field: 'user', children: [{ field: 'id' }] },
    fields: serviceFields(),
  };
  for (const serviceBudgets of [
    { profile: -1 },
    { profile: 2.5 },
    { '': 5 },
  ]) {
    const rejected = expectRejected({ ...request, serviceBudgets }, 'INVALID_SERVICE_BUDGET');
    assert.ok(rejected.rejection.message.length > 0);
  }
  assert.doesNotThrow(() => {
    const nullish = admit({ ...request, serviceBudgets: null as never });
    assert.equal(nullish.admitted, false);
    assert.equal(nullish.rejection.code, 'INVALID_SERVICE_BUDGET');
    const arrayish = admit({ ...request, serviceBudgets: ['profile', 5] as never });
    assert.equal(arrayish.admitted, false);
    assert.equal(arrayish.rejection.code, 'INVALID_SERVICE_BUDGET');
  });
});

test('malformed service ownership is rejected as an invalid field description', () => {
  const base = serviceFields();
  expectRejected(
    {
      selection: { field: 'broken' },
      fields: { broken: { baseCost: 1, service: '', type: { kind: 'scalar' } } },
    },
    'INVALID_FIELD_DESCRIPTION',
  );
  expectRejected(
    {
      selection: { field: 'broken' },
      fields: { broken: { baseCost: 1, service: 42, type: { kind: 'scalar' } } } as never,
    },
    'INVALID_FIELD_DESCRIPTION',
  );
  // Sanity: the same field with a proper owner plans fine.
  const ok = expectAdmitted({
    selection: { field: 'broken' },
    fields: { ...base, broken: { baseCost: 1, service: 'media', type: { kind: 'scalar' } } },
  });
  assert.equal(serviceNamed(ok, 'media').totalExact, '1');
});

test('a suppressed selection contributes neither service cost nor parameters', () => {
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        { field: 'id' },
        {
          field: 'friends',
          arguments: { first: 9 },
          include: { variable: 'expand', equals: true },
          children: [{ field: 'avatar' }],
        },
      ],
    },
    fields: serviceFields(),
    variables: { expand: false },
    serviceBudgets: { profile: 2, media: 0 },
  });
  // Only user 1 + id 1 survive; media reads nothing, so it has no bucket.
  assert.equal(result.breakdown.totalExact, '2');
  assert.equal(serviceNamed(result, 'profile').totalExact, '2');
  assert.ok(
    result.breakdown.serviceCosts.services.every((entry) => entry.service !== 'media'),
  );
  assert.equal(result.breakdown.parameters.length, 0);
});

test('a zero-length list retains its items at zero contribution', () => {
  const result = expectAdmitted({
    selection: {
      field: 'friends',
      arguments: { first: 0 },
      children: [{ field: 'avatar' }],
    },
    fields: serviceFields(),
    serviceBudgets: { media: 0 },
  });
  // friends base 1 only; the media avatar item stays listed with weight 0.
  assert.equal(result.breakdown.totalExact, '1');
  const media = serviceNamed(result, 'media');
  assert.equal(media.items.length, 1);
  assert.equal(media.items[0]!.occurrenceWeightExact, '0');
  assert.equal(media.items[0]!.contributionExact, '0');
  assert.equal(media.totalExact, '0');
  assert.equal(auditServiceCosts(result.breakdown).ok, true);
});

test('oversized per-service totals stay exact and comparable beyond 2^53', () => {
  const hugeFields: FieldDescriptions = {
    bucket: {
      baseCost: 0,
      service: 'warehouse',
      type: {
        kind: 'list',
        of: { kind: 'object' },
        lengthArgument: 'n',
        minLength: 0,
        maxLength: Number.MAX_SAFE_INTEGER,
      },
    },
    unit: {
      baseCost: 1_000_000_007_000_003n,
      service: 'warehouse',
      type: { kind: 'scalar' },
    },
  };
  const expected = BigInt(Number.MAX_SAFE_INTEGER) * 1_000_000_007_000_003n;

  const admitted = admit({
    selection: {
      field: 'bucket',
      arguments: { n: Number.MAX_SAFE_INTEGER },
      children: [{ field: 'unit' }],
    },
    fields: hugeFields,
    serviceBudgets: { warehouse: expected },
  });
  assert.equal(admitted.admitted, true);
  assert.ok(admitted.admitted);
  const warehouse = serviceNamed(admitted, 'warehouse');
  assert.equal(warehouse.totalExact, expected.toString(10));
  assert.equal(warehouse.exact, false);
  assert.equal(warehouse.total, Number.MAX_VALUE);
  assert.equal(auditServiceCosts(admitted.breakdown).ok, true);

  const over = admit({
    selection: {
      field: 'bucket',
      arguments: { n: Number.MAX_SAFE_INTEGER },
      children: [{ field: 'unit' }],
    },
    fields: hugeFields,
    serviceBudgets: { warehouse: expected - 1n },
  });
  assert.equal(over.admitted, false);
  assert.ok(!over.admitted);
  assert.equal(over.rejection.code, 'SERVICE_BUDGET_EXCEEDED');
  assert.equal(over.rejection.serviceCostExact, expected.toString(10));
});

test('interleaved admissions keep service accounting isolated', () => {
  const fields = serviceFields();
  const small: AdmissionRequest = {
    selection: {
      field: 'friends',
      arguments: { first: 2 },
      children: [{ field: 'avatar' }],
    },
    fields,
    serviceBudgets: { media: 8, profile: 1 },
  };
  const large: AdmissionRequest = {
    selection: {
      field: 'friends',
      arguments: { first: 40 },
      children: [{ field: 'avatar' }],
    },
    fields,
    serviceBudgets: { media: 100, profile: 1 },
  };

  // Interleave three admissions; state from one must never leak into another.
  const first = admit(small);
  const second = admit(large);
  const third = admit(small);

  assert.equal(first.admitted, true);
  assert.ok(first.admitted);
  // small media: 2 * 4 = 8 (at its inclusive cap); profile base 1.
  assert.equal(serviceNamed(first, 'media').totalExact, '8');

  assert.equal(second.admitted, false);
  assert.ok(!second.admitted);
  assert.equal(second.rejection.code, 'SERVICE_BUDGET_EXCEEDED');
  assert.equal(second.rejection.service, 'media');
  // large media: 40 * 4 = 160 > 100.
  assert.equal(second.rejection.serviceCostExact, '160');

  assert.equal(third.admitted, true);
  assert.ok(third.admitted);
  assert.deepEqual(third.breakdown, first.breakdown);
});

test('service accounting is deterministic for the same request', () => {
  const make = (): AdmissionRequest => ({
    selection: {
      field: 'user',
      children: [
        {
          field: 'friends',
          arguments: { first: 3 },
          children: [{ field: 'id' }, { field: 'avatar' }],
        },
      ],
    },
    fields: serviceFields(),
    serviceBudgets: { profile: 100, media: 100 },
  });
  const first = admit(make());
  const second = admit(make());
  assert.deepEqual(first, second);
});

test('every service item links back to a real step and uses the shared list length', () => {
  const result = expectAdmitted({
    selection: {
      field: 'user',
      children: [
        {
          field: 'friends',
          arguments: { first: { $var: 'take' } },
          children: [{ field: 'name' }, { field: 'avatar' }],
        },
      ],
    },
    fields: serviceFields(),
    variables: { take: 5 },
  });
  const ids = new Set(result.breakdown.steps.map((step) => step.id));
  for (const service of result.breakdown.serviceCosts.services) {
    for (const item of service.items) {
      assert.ok(ids.has(item.stepId), `item ${item.path} references an unknown step`);
    }
  }
  // Both child services see the same resolved length of 5 as their weight.
  const nameItem = serviceNamed(result, 'profile').items.find((item) => item.field === 'name')!;
  const avatarItem = serviceNamed(result, 'media').items[0]!;
  assert.equal(nameItem.occurrenceWeightExact, '5');
  assert.equal(avatarItem.occurrenceWeightExact, '5');
  assert.equal(result.breakdown.parameters[0]?.value, 5);
  assert.equal(auditServiceCosts(result.breakdown).ok, true);
});
