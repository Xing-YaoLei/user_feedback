/**
 * 故障域复制名额（出站/入站）测试：
 * 1) 同域复制同时占用该域的入站与出站名额；
 * 2) 首选源所在域出站名额占满时，改用合格的备用源；
 * 3) 名额耗尽时给出可核对的 domain-quota 阻塞依据（入站/出站分类）；
 * 4) 静态规划在名额约束下仍能独立复播并收敛。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MigrationPlanner } from '../src/planner.ts';
import { DomainQuotas, slotKey } from '../src/state.ts';
import type { BrokerSpec, PartitionSpec, PlannerInput } from '../src/types.ts';

function brokers5(): BrokerSpec[] {
  return [
    { id: 'b1', domain: 'd1', capacity: 3 },
    { id: 'b2', domain: 'd2', capacity: 3 },
    { id: 'b3', domain: 'd3', capacity: 3 },
    { id: 'b4', domain: 'd4', capacity: 3 },
    { id: 'b5', domain: 'd5', capacity: 3 },
  ];
}

function costs(): Record<string, number> {
  return { b1: 1, b2: 1, b3: 1, b4: 1, b5: 1 };
}

test('同域复制同时占用该域的入站与出站名额', () => {
  const brokers: BrokerSpec[] = [
    { id: 'b1', domain: 'dA', capacity: 2 },
    { id: 'b2', domain: 'dA', capacity: 2 },
  ];
  const partitions: PartitionSpec[] = [{ id: 'p1', replicas: 2, costs: { b1: 1, b2: 1 } }];
  const planner = new MigrationPlanner(
    brokers,
    partitions,
    { p1: ['b1'] },
    { p1: ['b1', 'b2'] },
    [],
    'rep',
    [{ id: 'dA', inbound: 1, outbound: 1 }],
  );

  const step = planner.nextStep();
  assert.equal(step.type, 'replicate');
  if (step.type !== 'replicate') return;
  assert.equal(step.source, 'b1');
  assert.equal(step.target, 'b2');
  // 源与目标都在 dA：入站、出站各计 1，两端名额都被这一次复制占满。
  const usage = planner.quotas.usage(planner.state);
  assert.equal(usage.inbound.get('dA'), 1);
  assert.equal(usage.outbound.get('dA'), 1);
  // 名额已满，无法再发起同域复制。
  assert.equal(planner.quotas.allows(planner.state, 'b1', 'b2'), false);
});

test('同域复制：出站名额为 0 时被挡下，返回 domain-quota(出站) 依据', () => {
  const brokers: BrokerSpec[] = [
    { id: 'b1', domain: 'dA', capacity: 2 },
    { id: 'b2', domain: 'dA', capacity: 2 },
  ];
  const partitions: PartitionSpec[] = [{ id: 'p1', replicas: 2, costs: { b1: 1, b2: 1 } }];
  const planner = new MigrationPlanner(
    brokers,
    partitions,
    { p1: ['b1'] },
    { p1: ['b1', 'b2'] },
    [],
    'rep',
    [{ id: 'dA', inbound: 1, outbound: 0 }],
  );
  const step = planner.nextStep();
  assert.ok('kind' in step && step.kind === 'blocked', '名额受阻应返回 blocked');
  if (!('kind' in step) || step.kind !== 'blocked') return;
  assert.equal(step.reason, 'domain-quota');
  assert.ok(step.quotaBlocked);
  const out = step.quotaBlocked!.find((q) => q.direction === 'outbound');
  assert.ok(out, '应报告出站名额受阻');
  assert.equal(out!.domain, 'dA');
  assert.equal(out!.limit, 0);
  assert.equal(out!.used, 0);
  assert.equal(step.pending[0].blocker, 'outbound-quota');
});

test('入站名额为 0 时目标域被挡下，返回 domain-quota(入站) 依据', () => {
  const brokers = brokers5();
  const partitions: PartitionSpec[] = [{ id: 'p1', replicas: 2, costs: costs() }];
  const planner = new MigrationPlanner(
    brokers,
    partitions,
    { p1: ['b1'] },
    { p1: ['b1', 'b2'] },
    [],
    'rep',
    [{ id: 'd1', inbound: 5, outbound: 5 }, { id: 'd2', inbound: 0, outbound: 5 }],
  );
  const step = planner.nextStep();
  assert.ok('kind' in step && step.kind === 'blocked', '名额受阻应返回 blocked');
  if (!('kind' in step) || step.kind !== 'blocked') return;
  assert.equal(step.reason, 'domain-quota');
  const inbound = step.quotaBlocked!.find((q) => q.direction === 'inbound');
  assert.ok(inbound);
  assert.equal(inbound!.domain, 'd2');
  assert.equal(inbound!.limit, 0);
  assert.equal(step.pending[0].blocker, 'inbound-quota');
});

test('首选源所在域出站占满时改用合格的备用源（同域备用源也同样记账）', () => {
  const brokers = brokers5();
  const partitions: PartitionSpec[] = [
    { id: 'p1', replicas: 2, costs: costs() },
    { id: 'p2', replicas: 2, costs: costs() },
  ];
  // p1: b1(d1) -> b2(d2)，先在 d1 出站上占一个名额。
  // p2: 实际副本 b1(d1)、b5(d5)，缺 b4(d4)。首选源是 b1（字典序）。
  const planner = new MigrationPlanner(
    brokers,
    partitions,
    { p1: ['b1'], p2: ['b1', 'b5'] },
    { p1: ['b1', 'b2'], p2: ['b4', 'b5'] },
    [],
    'rep',
    [
      { id: 'd1', inbound: 5, outbound: 1 },
      { id: 'd2', inbound: 5, outbound: 5 },
      { id: 'd4', inbound: 5, outbound: 5 },
      { id: 'd5', inbound: 5, outbound: 5 },
    ],
  );

  const first = planner.nextStep();
  assert.equal(first.type, 'replicate');
  if (first.type !== 'replicate') return;
  assert.equal(first.partition, 'p1');
  assert.equal(first.source, 'b1');

  // 第二个动作：p2 的首选源 b1 出站名额已满，必须改用备用源 b5。
  const second = planner.nextStep();
  assert.equal(second.type, 'replicate');
  if (second.type !== 'replicate') return;
  assert.equal(second.partition, 'p2');
  assert.equal(second.source, 'b5', '应从备用源 b5 复制，而不是被占满的 b1');
  assert.equal(second.target, 'b4');

  const usage = planner.quotas.usage(planner.state);
  assert.equal(usage.outbound.get('d1'), 1);
  assert.equal(usage.outbound.get('d5'), 1);
  assert.equal(usage.inbound.get('d2'), 1);
  assert.equal(usage.inbound.get('d4'), 1);

  // 已经发起的请求不归还名额，规划器只能等待它们追平。
  const third = planner.nextStep();
  assert.equal(third.type, 'await');
});

test('DomainQuotas：未登记的域不限名额，重复/负数名额被拒绝', () => {
  const q = new DomainQuotas([]);
  assert.equal(q.restricted, false);
  assert.equal(q.inboundOf('anything'), Number.POSITIVE_INFINITY);
  assert.equal(q.outboundOf('anything'), Number.POSITIVE_INFINITY);

  assert.throws(
    () => new DomainQuotas([{ id: 'd1', inbound: -1, outbound: 1 }]),
    /入站名额/,
  );
  assert.throws(
    () => new DomainQuotas([{ id: 'd1', inbound: 1, outbound: 1.5 }]),
    /出站名额/,
  );
  assert.throws(
    () => new DomainQuotas([
      { id: 'd1', inbound: 1, outbound: 1 },
      { id: 'd1', inbound: 2, outbound: 2 },
    ]),
    /重复/,
  );
});

test('静态规划在名额约束下生成完整轨迹并收敛：每次复制都不超出两端名额', () => {
  // p2 的首选源 b1(d1) 出站名额只有 1，必须改用备用源 b5(d5)。
  const brokers = brokers5();
  const partitions: PartitionSpec[] = [
    { id: 'p1', replicas: 2, costs: costs() },
    { id: 'p2', replicas: 2, costs: costs() },
  ];
  const planner = new MigrationPlanner(
    brokers,
    partitions,
    { p1: ['b1'], p2: ['b1', 'b5'] },
    { p1: ['b1', 'b2'], p2: ['b4', 'b5'] },
    [],
    'rep',
    [
      { id: 'd1', inbound: 5, outbound: 1 },
      { id: 'd2', inbound: 5, outbound: 5 },
      { id: 'd4', inbound: 5, outbound: 5 },
      { id: 'd5', inbound: 5, outbound: 5 },
    ],
  );
  // 独立复播：发起复制占用两端名额，追平后归还（进行中副本转实际副本）。
  const inbound = new Map<string, number>();
  const outbound = new Map<string, number>();
  const limitOut = (d: string) => (d === 'd1' ? 1 : 5);
  const domain = (b: string) => brokers.find((x) => x.id === b)!.domain;
  let actions = 0;
  for (let i = 0; i < 200; i++) {
    const step = planner.nextStep();
    actions++;
    if (step.type === 'done') break;
    if ('kind' in step && step.kind === 'blocked') {
      throw new Error(`不应 blocked: ${step.message}`);
    }
    if (step.type === 'replicate') {
      const s = domain(step.source);
      const t = domain(step.target);
      assert.ok((outbound.get(s) ?? 0) + 1 <= limitOut(s), '源域出站名额被突破');
      assert.ok((inbound.get(t) ?? 0) + 1 <= 5, '目标域入站名额被突破');
      outbound.set(s, (outbound.get(s) ?? 0) + 1);
      inbound.set(t, (inbound.get(t) ?? 0) + 1);
      const rid = planner.state.inflight.get(slotKey(step.partition, step.target))!;
      planner.confirmReplica(step.partition, step.target, rid);
      outbound.set(s, (outbound.get(s) ?? 0) - 1);
      inbound.set(t, (inbound.get(t) ?? 0) - 1);
    }
  }
  assert.ok(planner.isDone());
  assert.ok(actions > 0);
  const finalState: Record<string, string[]> = {};
  for (const [pid, set] of planner.state.actual) finalState[pid] = [...set].sort();
  assert.deepEqual(finalState, { p1: ['b1', 'b2'], p2: ['b4', 'b5'] });
});

test('进行中副本的源信息参与出站记账，缺省源只记目标域入站', () => {
  const brokers = brokers5();
  const input: PlannerInput = {
    brokers,
    partitions: [{ id: 'p1', replicas: 2, costs: costs() }],
    current: { p1: ['b1'] },
    inflight: [
      { partition: 'p1', broker: 'b2', requestId: 'r1', source: 'b1' },
      { partition: 'p1', broker: 'b4', requestId: 'r2' },
    ],
  };
  const planner = new MigrationPlanner(
    input.brokers,
    input.partitions,
    input.current,
    { p1: ['b1', 'b2'] },
    input.inflight,
    'rep',
    [],
  );
  const usage = planner.quotas.usage(planner.state);
  // r1 有源 b1 -> 记 d1 出站；r2 无源 -> 只记 d4 入站。
  assert.equal(usage.inbound.get('d2'), 1);
  assert.equal(usage.inbound.get('d4'), 1);
  assert.equal(usage.outbound.get('d1'), 1);
  assert.equal(usage.outbound.get('d4'), undefined);
  assert.ok(planner.state.inflight.has(slotKey('p1', 'b2')));
});
