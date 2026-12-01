import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeCatalog,
  normalizeRequest,
  normalizeSeparation,
  normalizeCapabilityCondition,
  DiscoveryError,
} from '../src/index.js';
import { endpoint } from './helpers.js';

test('normalizeCatalog accepts array or wrapped object and computes order-independent digest', () => {
  const a = [
    endpoint({ id: 'b', capabilities: ['x', 'a'] }),
    endpoint({ id: 'a', capabilities: ['a'] }),
  ];
  const c1 = normalizeCatalog(a);
  const c2 = normalizeCatalog({ version: 'v', entries: [...a].reverse() });

  assert.equal(c1.entryCount, 2);
  assert.deepEqual(c1.entries.map((e) => e.id), ['a', 'b']);
  assert.deepEqual(c1.entries[0].capabilities, ['a']);
  assert.deepEqual(c1.entries[1].capabilities, ['a', 'x']); // 能力去重排序
  assert.equal(c1.digest, c2.digest, '条目顺序不同但内容相同，digest 必须一致');
  assert.match(c1.digest, /^[0-9a-f]{64}$/);
});

test('normalizeCatalog maps common field aliases from the prompt vocabulary', () => {
  const normalized = normalizeCatalog([
    {
      endpointId: 'e-1',
      serviceName: 'orders',
      caps: ['order.create'],
      priorityOrder: 7,
      faultZone: 'zone-a',
      sharedEgressId: 'egress-a',
    },
  ]);
  const e = normalized.entries[0];
  assert.equal(e.id, 'e-1');
  assert.equal(e.service, 'orders');
  assert.deepEqual(e.capabilities, ['order.create']);
  assert.equal(e.priority, 7);
  assert.equal(e.zone, 'zone-a');
  assert.equal(e.egress, 'egress-a');
});

test('normalizeCatalog rejects entries missing required domain fields', () => {
  assert.throws(() => normalizeCatalog([{ id: 'x' }]), (e) => e.code === 'CATALOG_INVALID');
  assert.throws(
    () => normalizeCatalog([endpoint({ zone: '' })]),
    (e) => e.code === 'CATALOG_INVALID' && /故障区/.test(e.message),
  );
  assert.throws(
    () => normalizeCatalog([endpoint({ priority: 'not-a-number' })]),
    (e) => e.code === 'CATALOG_INVALID',
  );
});

test('normalizeCapabilityCondition converges string/array/DSL forms', () => {
  assert.deepEqual(normalizeCapabilityCondition('a'), { all: ['a'], any: [], none: [] });
  assert.deepEqual(normalizeCapabilityCondition(['b', 'a']), { all: ['b', 'a'], any: [], none: [] });
  assert.deepEqual(
    normalizeCapabilityCondition({ required: ['x'], anyOf: ['y'], forbidden: ['z'] }),
    { all: ['x'], any: ['y'], none: ['z'] },
  );
  assert.deepEqual(normalizeCapabilityCondition(undefined), { all: [], any: [], none: [] });
});

test('normalizeSeparation accepts every documented shorthand and defaults to no constraints', () => {
  assert.deepEqual(normalizeSeparation(undefined), { zone: false, egress: false, distinctEndpoints: true });
  assert.deepEqual(normalizeSeparation(true), { zone: true, egress: true, distinctEndpoints: true });
  assert.deepEqual(normalizeSeparation(false), { zone: false, egress: false, distinctEndpoints: true });
  assert.deepEqual(normalizeSeparation(['zone']), { zone: true, egress: false, distinctEndpoints: true });
  assert.deepEqual(normalizeSeparation(['故障区', '共享出口']), { zone: true, egress: true, distinctEndpoints: true });
  assert.deepEqual(
    normalizeSeparation({ zones: 'distinct', egress: { distinct: false } }),
    { zone: true, egress: false, distinctEndpoints: true },
  );
  assert.throws(() => normalizeSeparation(['region']), (e) => e.code === 'REQUEST_INVALID');
});

test('normalizeRequest accepts object roles, array roles and top-level shorthand with aliases', () => {
  const fromObject = normalizeRequest({
    roles: { main: { capabilities: ['a'] }, standby: { capabilities: ['a'] } },
    separation: { zone: true },
  });
  assert.equal(fromObject.roles.primary.role, 'primary');
  assert.equal(fromObject.roles.backup.role, 'backup');
  assert.deepEqual(fromObject.roles.primary.condition.all, ['a']);

  const fromArray = normalizeRequest({
    roles: [
      { role: '主用', capabilities: ['a'] },
      { role: '备用', capabilities: ['a'] },
    ],
  });
  assert.equal(fromArray.roles.primary.condition.all[0], 'a');
  assert.equal(fromArray.roles.backup.condition.all[0], 'a');

  const fromShorthand = normalizeRequest({ primary: ['a'], backup: { capabilities: { all: ['a'] } } });
  assert.equal(fromShorthand.roles.primary.condition.all[0], 'a');
  assert.equal(fromShorthand.roles.backup.condition.all[0], 'a');

  assert.throws(() => normalizeRequest({}), (e) => e instanceof DiscoveryError && e.code === 'REQUEST_INVALID');
  assert.throws(
    () => normalizeRequest({ roles: { primary: ['a'] } }),
    (e) => e.code === 'REQUEST_INVALID' && /backup/.test(e.message),
  );
});
