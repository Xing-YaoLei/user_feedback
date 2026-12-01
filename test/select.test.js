import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveCombination, matchesCondition, DiscoveryError } from '../src/index.js';
import { endpoint, catalog, request, headlineFixture } from './helpers.js';

const resolve = (entries, req) => resolveCombination(catalog(entries), req);

test('happy path: picks the best primary then its best feasible backup by preference', () => {
  const entries = [
    endpoint({ id: 'p1', role: 'primary', priority: 1, zone: 'z1', egress: 'g1' }),
    endpoint({ id: 'p2', role: 'primary', priority: 2, zone: 'z2', egress: 'g2' }),
    endpoint({ id: 'b1', role: 'backup', priority: 1, zone: 'z3', egress: 'g3' }),
    endpoint({ id: 'b2', role: 'backup', priority: 2, zone: 'z4', egress: 'g4' }),
  ];
  const result = resolve(entries, request());

  assert.equal(result.ok, true);
  assert.equal(result.status, 'selected');
  assert.equal(result.selected.roles.primary.endpoint.id, 'p1');
  assert.equal(result.selected.roles.backup.endpoint.id, 'b1');
  assert.deepEqual(result.ranking.key, [1, 'p1', 1, 'b1']);
  assert.deepEqual(result.ranking.candidateCounts, { primary: 2, backup: 2 });
  assert.equal(result.ranking.evaluatedPairCount, 4);
  assert.equal(result.ranking.feasiblePairCount, 4);
  assert.deepEqual(result.selected.separationSatisfied, {
    distinctEndpoints: true,
    zoneDifferent: true,
    egressDifferent: true,
  });
  assert.match(result.combinationId, /^combo_[0-9a-f]{16}$/);
});

test('headline rule: preferred primary trapped by shared zone/egress is skipped and later combos evaluated', () => {
  const fixture = headlineFixture();
  const result = resolveCombination(fixture.catalog, fixture.request);

  assert.equal(result.ok, true);
  // 首选主端点 p1 没有任何合规备用，必须跳过；最终选 p2 + 顺位最高的可行备用 b1。
  assert.equal(result.selected.roles.primary.endpoint.id, 'p2');
  assert.equal(result.selected.roles.backup.endpoint.id, 'b1');
  assert.deepEqual(result.selected.skippedPrimaryEndpointIds, ['p1']);
  assert.deepEqual(result.ranking.key, [2, 'p2', 1, 'b1']);

  const p1Diagnostic = result.diagnostics.roleDiagnostics.find((d) => d.primaryEndpointId === 'p1');
  assert.equal(p1Diagnostic.feasibleBackupIds.length, 0);
  assert.equal(p1Diagnostic.blockedPairCount, 3);

  const zoneConflict = result.diagnostics.conflicts.find((c) => c.code === 'SHARED_ZONE' && c.sharedValue === 'z-a');
  assert.ok(zoneConflict, '应汇总出 SHARED_ZONE z-a 冲突约束');
  assert.deepEqual(
    zoneConflict.occurrences.map((o) => `${o.primaryEndpointId}↔${o.backupEndpointId}`).sort(),
    ['p1↔b1', 'p1↔b2'],
  );
  const egressConflict = result.diagnostics.conflicts.find((c) => c.code === 'SHARED_EGRESS' && c.sharedValue === 'g-a');
  assert.ok(egressConflict);
  assert.deepEqual(egressConflict.occurrences, [{ primaryEndpointId: 'p1', backupEndpointId: 'b3' }]);

  const narrative = result.explanation.join('\n');
  assert.match(narrative, /主端点 p1/);
  assert.match(narrative, /共用故障区 z-a/);
  assert.match(narrative, /共用共享出口 g-a/);
  assert.match(narrative, /跳过该主端点，继续评估其余组合/);
  assert.match(narrative, /选定总体最优组合：主用 p2/);
});

test('zone-only separation blocks a same-zone backup even when egress differs', () => {
  const entries = [
    endpoint({ id: 'p1', role: 'primary', priority: 1, zone: 'z-a', egress: 'g-shared' }),
    endpoint({ id: 'p2', role: 'primary', priority: 2, zone: 'z-b', egress: 'g-b' }),
    // 两个备用都与 p1 同故障区，但出口各不相同（出口隔开未启用，不应参与判定）。
    endpoint({ id: 'b1', role: 'backup', priority: 1, zone: 'z-a', egress: 'g-x1' }),
    endpoint({ id: 'b2', role: 'backup', priority: 2, zone: 'z-a', egress: 'g-x2' }),
  ];
  const req = request({ separation: { zone: true, egress: false } });
  const result = resolve(entries, req);

  assert.equal(result.ok, true);
  assert.equal(result.selected.roles.primary.endpoint.id, 'p2');
  assert.equal(result.selected.roles.backup.endpoint.id, 'b1');
  assert.deepEqual(result.selected.skippedPrimaryEndpointIds, ['p1']);
  const zoneConflicts = result.diagnostics.conflicts.filter((c) => c.code === 'SHARED_ZONE');
  assert.equal(zoneConflicts.length, 1);
  assert.equal(zoneConflicts[0].sharedValue, 'z-a');
  assert.deepEqual(
    zoneConflicts[0].occurrences.map((o) => o.backupEndpointId).sort(),
    ['b1', 'b2'],
  );
  assert.ok(!result.diagnostics.conflicts.some((c) => c.code === 'SHARED_EGRESS'), 'egress 未要求隔开时不应产生出口冲突');
});

test('egress-only separation blocks pair sharing an egress across different zones', () => {
  const entries = [
    endpoint({ id: 'p1', role: 'primary', priority: 1, zone: 'z-1', egress: 'g-a' }),
    endpoint({ id: 'p2', role: 'primary', priority: 2, zone: 'z-4', egress: 'g-c' }),
    endpoint({ id: 'b1', role: 'backup', priority: 1, zone: 'z-2', egress: 'g-a' }),
    endpoint({ id: 'b2', role: 'backup', priority: 2, zone: 'z-3', egress: 'g-a' }),
  ];
  const req = request({ separation: { zone: false, egress: true } });
  const result = resolve(entries, req);

  assert.equal(result.ok, true);
  assert.equal(result.selected.roles.primary.endpoint.id, 'p2');
  assert.equal(result.selected.roles.backup.endpoint.id, 'b1');
  assert.deepEqual(result.selected.skippedPrimaryEndpointIds, ['p1']);
  const egressConflicts = result.diagnostics.conflicts.filter((c) => c.code === 'SHARED_EGRESS');
  assert.equal(egressConflicts.length, 1, '同一共享出口值应去重为一条冲突约束');
  assert.equal(egressConflicts[0].sharedValue, 'g-a');
  assert.deepEqual(
    egressConflicts[0].occurrences.map((o) => `${o.primaryEndpointId}:${o.backupEndpointId}`).sort(),
    ['p1:b1', 'p1:b2'],
  );
  assert.ok(!result.diagnostics.conflicts.some((c) => c.code === 'SHARED_ZONE'), 'zone 未要求隔开时不应产生区域冲突');
});

test('separation disabled allows same zone and same egress as long as endpoints differ', () => {
  const entries = [
    endpoint({ id: 'p1', role: 'primary', priority: 1, zone: 'z-a', egress: 'g-a' }),
    endpoint({ id: 'b1', role: 'backup', priority: 1, zone: 'z-a', egress: 'g-a' }),
  ];
  const result = resolve(entries, request({ separation: false }));
  assert.equal(result.ok, true);
  assert.equal(result.selected.roles.primary.endpoint.id, 'p1');
  assert.equal(result.selected.roles.backup.endpoint.id, 'b1');
});

test('capability DSL supports all/any/none and plain array shorthand per role', () => {
  const entries = [
    endpoint({ id: 'good', priority: 5, capabilities: ['a', 'b'] }),
    endpoint({ id: 'only-a', priority: 1, capabilities: ['a'] }),
    endpoint({ id: 'with-forbidden', priority: 2, capabilities: ['a', 'b', 'd'] }),
    endpoint({ id: 'no-a', priority: 1, capabilities: ['b'] }),
  ];
  const req = request({
    roles: {
      primary: { capabilities: { all: ['a'], any: ['b', 'c'], none: ['d'] } },
      backup: { capabilities: ['a'] },
    },
    separation: { zone: false, egress: false },
  });
  const result = resolve(entries, req);

  assert.equal(result.ok, true, result.explanation.join('\n'));
  // 主用条件只命中 good；备用数组条件命中 only-a / with-forbidden / good，
  // 其中 priority 最高（最小）的 only-a 成为备用；good 与自身配对被互异约束排除。
  assert.equal(result.selected.roles.primary.endpoint.id, 'good');
  assert.equal(result.selected.roles.backup.endpoint.id, 'only-a');
});

test('matchesCondition truth table for all/any/none', () => {
  const ep = endpoint({ capabilities: ['a', 'b'] });
  assert.equal(matchesCondition(ep, { all: ['a'], any: [], none: [] }), true);
  assert.equal(matchesCondition(ep, { all: ['a', 'c'], any: [], none: [] }), false);
  assert.equal(matchesCondition(ep, { all: [], any: ['c', 'b'], none: [] }), true);
  assert.equal(matchesCondition(ep, { all: [], any: ['c', 'd'], none: [] }), false);
  assert.equal(matchesCondition(ep, { all: ['a'], any: [], none: ['b'] }), false);
  assert.equal(matchesCondition(ep, { all: [], any: [], none: ['d'] }), true);
});

test('missing capability endpoint returns blocked role with reason and condition', () => {
  const entries = [
    endpoint({ id: 'p1', role: 'primary', capabilities: ['cap.a'] }),
    endpoint({ id: 'b1', role: 'backup', capabilities: ['cap.a'] }),
  ];
  const req = request({
    roles: {
      primary: { capabilities: ['cap.a'] },
      backup: { capabilities: ['ghost.cap'] },
    },
  });
  const result = resolve(entries, req);

  assert.equal(result.ok, false);
  assert.equal(result.status, 'blocked');
  assert.equal(result.code, 'MISSING_ROLE_ENDPOINT');
  assert.equal(result.blockedRoles.length, 1);
  assert.equal(result.blockedRoles[0].role, 'backup');
  assert.equal(result.blockedRoles[0].reasonCode, 'NO_CAPABILITY_MATCH');
  assert.deepEqual(result.roleStatus.backup, { candidateCount: 0, state: 'missing', reasonCode: 'NO_CAPABILITY_MATCH' });
  assert.match(result.explanation.join('\n'), /ghost\.cap/);
  assert.match(result.explanation.join('\n'), /备用/);
});

test('service scope with no catalog entries blocks both roles', () => {
  const entries = [endpoint({ id: 'bill-1', service: 'billing' })];
  const req = request({ service: 'orders' });
  const result = resolve(entries, req);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MISSING_ROLE_ENDPOINT');
  assert.deepEqual(result.blockedRoles.map((r) => r.role).sort(), ['backup', 'primary']);
  assert.ok(result.blockedRoles.every((r) => r.reasonCode === 'NO_ENDPOINT_IN_SERVICE_SCOPE'));
});

test('disabled/retired/unhealthy entries are excluded and an active lower-priority endpoint wins', () => {
  const entries = [
    endpoint({ id: 'dead-p', role: 'primary', priority: 0, zone: 'zp-dead', egress: 'gp-dead', status: 'disabled' }),
    endpoint({ id: 'sick-p', role: 'primary', priority: 1, zone: 'zp-sick', egress: 'gp-sick', healthy: false }),
    endpoint({ id: 'live-p', role: 'primary', priority: 2, zone: 'zp-live', egress: 'gp-live' }),
    endpoint({ id: 'dead-b', role: 'backup', priority: 0, zone: 'zb-dead', egress: 'gb-dead', status: 'retired' }),
    endpoint({ id: 'live-b', role: 'backup', priority: 1, zone: 'zb-live', egress: 'gb-live' }),
  ];
  const result = resolve(entries, request());
  assert.equal(result.ok, true, result.explanation.join('\n'));
  assert.equal(result.catalog.availableCount, 2);
  assert.equal(result.selected.roles.primary.endpoint.id, 'live-p');
  assert.equal(result.selected.roles.backup.endpoint.id, 'live-b');
});

test('all capability matches unavailable reports ALL_MATCHING_ENDPOINTS_UNAVAILABLE', () => {
  const entries = [
    endpoint({ id: 'p1', role: 'primary', status: 'down' }),
    endpoint({ id: 'b1', role: 'backup', status: 'unhealthy' }),
  ];
  const result = resolve(entries, request());
  assert.equal(result.ok, false);
  assert.ok(result.blockedRoles.every((r) => r.reasonCode === 'ALL_MATCHING_ENDPOINTS_UNAVAILABLE'));
  assert.deepEqual(result.blockedRoles[0].detail.unavailable.map((u) => u.id).sort(), ['p1']);
});

test('no feasible pair under separation returns blocked roles plus conflict constraints', () => {
  const entries = [
    endpoint({ id: 'only-p', role: 'primary', priority: 1, zone: 'z-a', egress: 'g-a' }),
    endpoint({ id: 'only-b', role: 'backup', priority: 1, zone: 'z-a', egress: 'g-a' }),
  ];
  const result = resolve(entries, request());

  assert.equal(result.ok, false);
  assert.equal(result.status, 'blocked');
  assert.equal(result.code, 'SEPARATION_CONFLICT');
  assert.deepEqual(result.blockedRoles.map((r) => r.role).sort(), ['backup', 'primary']);
  assert.ok(result.blockedRoles.every((r) => r.reasonCode === 'NO_FEASIBLE_COMBINATION'));

  const codes = result.conflicts.map((c) => c.code).sort();
  assert.deepEqual(codes, ['SHARED_EGRESS', 'SHARED_ZONE']);
  const zone = result.conflicts.find((c) => c.code === 'SHARED_ZONE');
  assert.equal(zone.constraint.type, 'distinct');
  assert.equal(zone.sharedValue, 'z-a');
  assert.deepEqual(zone.occurrences, [{ primaryEndpointId: 'only-p', backupEndpointId: 'only-b' }]);
  assert.equal(result.pairConflicts[0].violations.length, 2);
  assert.match(result.explanation.join('\n'), /冲突约束 SHARED_ZONE/);
  assert.match(result.explanation.join('\n'), /z-a/);
});

test('a single endpoint matching both roles cannot pair with itself', () => {
  const entries = [endpoint({ id: 'solo', priority: 1, zone: 'z1', egress: 'g1' })];
  const result = resolve(entries, request({ separation: { zone: false, egress: false } }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NO_FEASIBLE_COMBINATION');
  assert.equal(result.conflicts[0].code, 'SAME_ENDPOINT');
  assert.equal(result.conflicts[0].sharedValue, 'solo');
});

test('determinism: shuffled entries and repeated calls yield identical result and explanation', () => {
  const fixture = headlineFixture();
  const { entries, request: req } = fixture;
  const ordered = resolveCombination(catalog(entries), req);

  const shuffledEntries = [...entries].reverse().map((e) => ({ ...e, capabilities: [...e.capabilities].reverse() }));
  const shuffled = resolveCombination(catalog(shuffledEntries), req);
  const repeated = resolveCombination(catalog(entries), req);

  assert.deepStrictEqual(shuffled, ordered);
  assert.deepStrictEqual(repeated, ordered);
  assert.deepEqual(shuffled.explanation, ordered.explanation);
});

test('priority ties are broken by endpoint id lexicographically for both roles', () => {
  const entries = [
    endpoint({ id: 'p-b', role: 'primary', priority: 5, zone: 'z-pb', egress: 'g-pb' }),
    endpoint({ id: 'p-a', role: 'primary', priority: 5, zone: 'z-pa', egress: 'g-pa' }),
    endpoint({ id: 'b-z', role: 'backup', priority: 10, zone: 'z-bz', egress: 'g-bz' }),
    endpoint({ id: 'b-a', role: 'backup', priority: 10, zone: 'z-ba', egress: 'g-ba' }),
  ];
  const result = resolve(entries, request());
  assert.equal(result.selected.roles.primary.endpoint.id, 'p-a');
  assert.equal(result.selected.roles.backup.endpoint.id, 'b-a');
});

test('single-object call form, array roles and role aliases are accepted', () => {
  const payload = {
    catalog: catalog([
      endpoint({ id: 'p1', role: 'main', priority: 1, zone: 'z1', egress: 'g1' }),
      endpoint({ id: 'b1', role: 'standby', priority: 1, zone: 'z2', egress: 'g2' }),
    ]),
    request: {
      roles: [
        { role: 'main', capabilities: ['cap.a'] },
        { role: 'standby', capabilities: ['cap.a'] },
      ],
      separation: ['故障区', '共享出口'],
    },
  };
  const result = resolveCombination(payload);
  assert.equal(result.ok, true);
  assert.equal(result.selected.roles.primary.endpoint.id, 'p1');
  assert.equal(result.selected.roles.backup.endpoint.id, 'b1');
});

test('separation object with descriptive values and Chinese keys normalizes to enabled', () => {
  const entries = [
    endpoint({ id: 'p1', role: 'primary', zone: 'z-a', egress: 'g-a' }),
    endpoint({ id: 'b1', role: 'backup', zone: 'z-a', egress: 'g-a' }),
    endpoint({ id: 'b2', role: 'backup', zone: 'z-b', egress: 'g-b' }),
  ];
  const req = request({ separation: { 故障区: 'distinct', 共享出口: { distinct: true } } });
  const result = resolve(entries, req);
  assert.equal(result.ok, true);
  // p1 与 b1 双共享被阻断，最佳可行备用是 b2。
  assert.equal(result.selected.roles.backup.endpoint.id, 'b2');
  assert.deepEqual(result.request.separation, { zone: true, egress: true, distinctEndpoints: true });
});

test('roleOrder backup-first changes the ranking key order deterministically', () => {
  const entries = [
    endpoint({ id: 'p1', role: 'primary', priority: 1, zone: 'z1', egress: 'g1' }),
    endpoint({ id: 'b1', role: 'backup', priority: 1, zone: 'z2', egress: 'g2' }),
  ];
  const req = request({ roleOrder: ['backup', 'primary'] });
  const result = resolve(entries, req);
  assert.equal(result.ok, true);
  assert.deepEqual(result.ranking.roleOrder, ['backup', 'primary']);
  assert.deepEqual(result.ranking.key, [1, 'b1', 1, 'p1']);
});

test('alternatives are ranked and bounded by maxAlternatives', () => {
  const entries = [];
  for (let i = 0; i < 3; i += 1) {
    entries.push(endpoint({ id: `p${i}`, role: 'primary', priority: i + 1, zone: `zp${i}`, egress: `gp${i}` }));
    entries.push(endpoint({ id: `b${i}`, role: 'backup', priority: i + 1, zone: `zb${i}`, egress: `gb${i}` }));
  }
  const req = request({ maxAlternatives: 2 });
  const result = resolve(entries, req);
  assert.equal(result.ok, true);
  assert.equal(result.alternatives.length, 2);
  assert.deepEqual(result.alternatives.map((a) => a.rank), [2, 3]);
  // 备选键必须严格按偏好升序。
  const keys = [result.ranking.key, ...result.alternatives.map((a) => a.key)];
  for (let i = 1; i < keys.length; i += 1) {
    assert.ok(JSON.stringify(keys[i - 1]) <= JSON.stringify(keys[i]), '备选应按排序键递增');
  }
});

test('malformed catalog and request throw DiscoveryError with stable codes', () => {
  assert.throws(
    () => resolveCombination([{ id: 'bad' }], request()),
    (error) => error instanceof DiscoveryError && error.code === 'CATALOG_INVALID',
  );
  assert.throws(
    () => resolveCombination(catalog([endpoint()]), {}),
    (error) => error instanceof DiscoveryError && error.code === 'REQUEST_INVALID',
  );
  assert.throws(
    () => resolveCombination(catalog([endpoint()]), request({ separation: ['region'] })),
    (error) => error instanceof DiscoveryError && error.code === 'REQUEST_INVALID',
  );
  assert.throws(
    () => resolveCombination(null, request()),
    (error) => error instanceof DiscoveryError && error.code === 'CATALOG_INVALID',
  );
});
