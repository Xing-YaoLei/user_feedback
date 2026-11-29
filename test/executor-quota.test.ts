/**
 * 执行器故障域名额测试：验收场景。
 *
 * 1) 先挂住一条跨域复制（不结算），然后重新规划；
 * 2) 另一条有备用源的复制应能继续启动（首选源出站已满 -> 用备用源）；
 * 3) 旧请求的迟到终态只归还它占用的两端名额，且每个请求只归还一次；
 * 4) 受阻分区只等待相关名额，其他可行动作继续推进；
 * 5) 删除副本仍以“已追平的覆盖情况”为准（新副本追平后才删旧副本）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ManualReplicationAdapter } from '../src/adapter.ts';
import { MigrationExecutor } from '../src/executor.ts';
import type { BrokerSpec, DomainQuotaSpec, PartitionSpec } from '../src/types.ts';

function brokers5(): BrokerSpec[] {
  return [
    { id: 'b1', domain: 'd1', capacity: 2 },
    { id: 'b2', domain: 'd2', capacity: 2 },
    { id: 'b3', domain: 'd3', capacity: 2 },
    { id: 'b4', domain: 'd4', capacity: 2 },
    { id: 'b5', domain: 'd5', capacity: 2 },
  ];
}

function partitions2(): PartitionSpec[] {
  return [
    { id: 'p1', replicas: 2, costs: { b1: 0, b2: 5, b3: 5, b4: 5, b5: 5 } },
    { id: 'p2', replicas: 2, costs: { b1: 0, b2: 5, b3: 5, b4: 1, b5: 0 } },
  ];
}

function quotas(): DomainQuotaSpec[] {
  return [
    { id: 'd1', inbound: 3, outbound: 1 },
    { id: 'd2', inbound: 3, outbound: 3 },
    { id: 'd3', inbound: 3, outbound: 3 },
    { id: 'd4', inbound: 3, outbound: 3 },
    { id: 'd5', inbound: 3, outbound: 3 },
  ];
}

function rejectedCount(exec: MigrationExecutor, requestId: string): number {
  return exec.events.filter((e) => e.type === 'replica-rejected' && e.requestId === requestId).length;
}

test('验收：挂住跨域复制后重规划，备用源复制继续，迟到终态只归还两端名额一次', () => {
  const allBrokers = brokers5();
  const parts = partitions2();
  const current = { p1: ['b1'], p2: ['b1', 'b5'] };
  // 目标：p1 增 b2（i1 在途），p2 删 b1 增 b4（i2 在途）。
  const target = { p1: ['b1', 'b2'], p2: ['b4', 'b5'] };

  const adapter = new ManualReplicationAdapter();
  const exec = new MigrationExecutor(allBrokers, parts, current, target, adapter, [], quotas());

  // 1) 第一条复制：p1 从 b1(d1) 到 b2(d2)，占用 d1 出站 1 + d2 入站 1。
  const first = exec.tick();
  assert.equal(first.kind, 'replicate');
  if (first.kind !== 'replicate') return;
  assert.equal(first.action.partition, 'p1');
  assert.equal(first.action.source, 'b1');
  assert.equal(first.action.target, 'b2');
  const staleRequestId = first.requestId;
  // 故意不结算这条复制，模拟“挂住”。
  assert.equal(adapter.getRequest(staleRequestId)!.settled, false);

  let usage = exec.getQuotaUsage();
  assert.deepEqual(usage, { inbound: { d2: 1 }, outbound: { d1: 1 } });
  exec.assertQuotasHold();

  // 2) 重新规划：旧请求继续占名额，规划需据此刻画继续分配。
  const replanned = exec.replan(target);
  assert.equal(replanned.ok, true);
  usage = exec.getQuotaUsage();
  // 重新规划不改变已发出的请求所占名额。
  assert.deepEqual(usage, { inbound: { d2: 1 }, outbound: { d1: 1 } });

  // 第二条复制：p2 增 b4。首选源 b1(d1) 出站已满，应改用备用源 b5(d5)。
  const second = exec.tick();
  assert.equal(second.kind, 'replicate');
  if (second.kind !== 'replicate') return;
  assert.equal(second.action.partition, 'p2');
  assert.equal(second.action.source, 'b5', '应改用备用源 b5');
  assert.equal(second.action.target, 'b4');
  const p2RequestId = second.requestId;

  usage = exec.getQuotaUsage();
  assert.deepEqual(usage.inbound, { d2: 1, d4: 1 });
  assert.deepEqual(usage.outbound, { d1: 1, d5: 1 });

  // 旧请求迟到终态（失败）：只归还它占用的 d1 出站与 d2 入站各 1；
  // 另一条 copy 仍原样持有 d5 出站 / d4 入站，不受任何影响。
  adapter.fail(staleRequestId);
  exec.tick();
  exec.assertQuotasHold();
  assert.equal(rejectedCount(exec, staleRequestId), 1, '旧请求的终态只应结算一次');
  // 挂住的旧请求已不在 inflight 中。
  assert.ok(!exec.getInflight().some((r) => r.requestId === staleRequestId));
  // 另一条复制毫发无损：仍以同一 requestId 占用自己的两端名额。
  const p2Inflight = exec.getInflight().find((r) => r.requestId === p2RequestId);
  assert.ok(p2Inflight, '另一条在途复制不应被旧请求的迟到达标冲掉');
  assert.equal(p2Inflight!.source, 'b5');
  // 归还的 d1 出站 / d2 入站允许 p1 重新起步（新请求）。
  const p1Again = exec.getInflight().find((r) => r.partition === 'p1' && r.requestId !== staleRequestId);
  if (p1Again) {
    assert.equal(p1Again.source, 'b1');
    assert.equal(p1Again.broker, 'b2');
  }
  // 反复 tick 都不会二次归还名额（usage 保持非负且合规）。
  for (let i = 0; i < 5; i++) {
    exec.tick();
    exec.assertQuotasHold();
    for (const v of Object.values(exec.getQuotaUsage().inbound)) assert.ok(v >= 0);
    for (const v of Object.values(exec.getQuotaUsage().outbound)) assert.ok(v >= 0);
  }
  assert.equal(rejectedCount(exec, staleRequestId), 1, '多次 tick 后仍只结算一次');
});

test('备用源复制可成功收敛，且另一挂住请求的占用始终保留到其终态', () => {
  const allBrokers = brokers5();
  const parts = partitions2();
  const current = { p1: ['b1'], p2: ['b1', 'b5'] };
  const target = { p1: ['b1', 'b2'], p2: ['b4', 'b5'] };

  const adapter = new ManualReplicationAdapter();
  const exec = new MigrationExecutor(allBrokers, parts, current, target, adapter, [], quotas());

  const first = exec.tick();
  assert.equal(first.kind, 'replicate');
  if (first.kind !== 'replicate') return;
  const staleRequestId = first.requestId;

  const second = exec.tick();
  assert.equal(second.kind, 'replicate');
  if (second.kind !== 'replicate') return;
  assert.equal(second.action.source, 'b5');

  // 结算备用源复制（成功）：p2 的 b4 副本追平并被接纳。
  adapter.succeed(second.requestId);
  exec.tick();
  // p2 目标已满足：b4 已确认，b1 旧副本可安全删除。
  exec.assertQuotasHold();
  // 挂住的旧请求仍占着 d1 出站 / d2 入站，直到它的终态才归还。
  let usage = exec.getQuotaUsage();
  assert.equal(usage.outbound.d1 ?? 0, 1, '挂住请求的源域出站名额仍被占用');
  assert.equal(usage.inbound.d2 ?? 0, 1, '挂住请求的目标域入站名额仍被占用');
  assert.ok(exec.getInflight().some((r) => r.requestId === staleRequestId));

  // 挂住请求成功迟到：它确实落在当前目标上（p1 需要 b2），应被接纳。
  adapter.succeed(staleRequestId);
  exec.tick();
  assert.ok(exec.events.some(
    (e) => e.type === 'replica-confirmed' && e.requestId === staleRequestId,
  ));
  // p1 的目标此时已满足，最终收敛。
  for (let i = 0; i < 20; i++) {
    const o = exec.runUntilWaiting();
    exec.assertQuotasHold();
    if (o.kind === 'done') break;
    if (o.kind === 'await') adapter.succeed(o.requestId);
    if (o.kind === 'blocked') throw new Error(`不应 blocked: ${o.blocked.message}`);
  }
  assert.deepEqual(exec.getCurrent(), target);
});

test('受阻分区只等待相关名额，其他不受名额限制的动作继续推进', () => {
  const allBrokers = brokers5();
  // p1: b1 -> b2 目标域 d2 入站名额为 0，永远受阻。
  // p2: b3 -> b4 目标域 d4 名额充足，应能继续。
  const parts: PartitionSpec[] = [
    { id: 'p1', replicas: 2, costs: { b1: 0, b2: 5, b3: 5, b4: 5, b5: 5 } },
    { id: 'p2', replicas: 2, costs: { b1: 1, b2: 1, b3: 0, b4: 5, b5: 1 } },
  ];
  const current = { p1: ['b1'], p2: ['b3'] };
  const target = { p1: ['b1', 'b2'], p2: ['b3', 'b4'] };
  const qs: DomainQuotaSpec[] = [
    { id: 'd1', inbound: 5, outbound: 5 },
    { id: 'd2', inbound: 0, outbound: 5 },
    { id: 'd3', inbound: 5, outbound: 5 },
    { id: 'd4', inbound: 5, outbound: 5 },
    { id: 'd5', inbound: 5, outbound: 5 },
  ];

  const adapter = new ManualReplicationAdapter();
  const exec = new MigrationExecutor(allBrokers, parts, current, target, adapter, [], qs);

  // p2 的复制应先被发起（p1 目标域入站为 0，直接受阻）。
  const step = exec.tick();
  assert.equal(step.kind, 'replicate');
  if (step.kind !== 'replicate') return;
  assert.equal(step.action.partition, 'p2');
  assert.equal(step.action.target, 'b4');

  // 推进 p2 完成，p1 保持受阻。
  adapter.succeed(step.requestId);
  const blocked = exec.runUntilWaiting();
  assert.equal(blocked.kind, 'blocked');
  if (blocked.kind !== 'blocked') return;
  assert.equal(blocked.blocked.reason, 'domain-quota');
  const inbound = blocked.blocked.quotaBlocked!.find((q) => q.direction === 'inbound');
  assert.ok(inbound);
  assert.equal(inbound!.domain, 'd2');
  assert.equal(inbound!.waiting[0].partition, 'p1');
  // p2 已整体完成，不受 p1 的名额阻塞影响。
  assert.deepEqual(exec.getCurrent().p2, ['b3', 'b4']);
});

test('源 Broker 退出：该复制的目标槽位与两端名额一并释放，迟到达标被忽略', () => {
  const allBrokers: BrokerSpec[] = [
    { id: 'b1', domain: 'd1', capacity: 2 },
    { id: 'b2', domain: 'd2', capacity: 2 },
    { id: 'b3', domain: 'd3', capacity: 2 },
    { id: 'b4', domain: 'd4', capacity: 2 },
  ];
  const parts: PartitionSpec[] = [
    { id: 'p1', replicas: 2, costs: { b1: 1, b2: 0, b3: 5, b4: 5 } },
  ];
  const qs: DomainQuotaSpec[] = [
    { id: 'd1', inbound: 5, outbound: 5 },
    { id: 'd2', inbound: 5, outbound: 5 },
    { id: 'd3', inbound: 5, outbound: 5 },
    { id: 'd4', inbound: 5, outbound: 5 },
  ];
  const adapter = new ManualReplicationAdapter();
  const exec = new MigrationExecutor(
    allBrokers, parts, { p1: ['b2'] }, { p1: ['b2', 'b4'] }, adapter, [], qs,
  );

  const rep = exec.tick();
  assert.equal(rep.kind, 'replicate');
  if (rep.kind !== 'replicate') return;
  assert.equal(rep.action.source, 'b2');
  assert.deepEqual(exec.getQuotaUsage(), { inbound: { d4: 1 }, outbound: { d2: 1 } });

  // 源 Broker b2 退出：b2->b4 的复制失败，槽位与两端名额一并释放。
  const down = exec.brokerDown('b2');
  assert.equal(down.ok, true);
  assert.equal(exec.getInflight().length, 0);
  assert.deepEqual(exec.getQuotaUsage(), { inbound: {}, outbound: {} });
  exec.assertQuotasHold();

  // 该复制已因源退出而被适配器结算为失败；迟到的对账 tick 不会接纳它。
  exec.tick();
  assert.ok(!exec.events.some(
    (e) => e.type === 'replica-confirmed' && e.requestId === rep.requestId,
  ));
  assert.ok(!exec.getCurrent().p1.includes('b4'));
  exec.assertQuotasHold();
});

test('删除仍以已追平的覆盖情况为准：新副本追平后才删除旧副本', () => {
  const allBrokers = brokers5();
  const parts: PartitionSpec[] = [
    { id: 'p1', replicas: 2, costs: { b1: 0, b2: 5, b3: 5, b4: 5, b5: 5 } },
  ];
  const current = { p1: ['b1', 'b2'] };
  const target = { p1: ['b1', 'b3'] };
  const qs: DomainQuotaSpec[] = [
    { id: 'd1', inbound: 5, outbound: 5 },
    { id: 'd2', inbound: 5, outbound: 5 },
    { id: 'd3', inbound: 5, outbound: 5 },
  ];

  const adapter = new ManualReplicationAdapter();
  const exec = new MigrationExecutor(allBrokers, parts, current, target, adapter, [], qs);

  // 先复制 b3（新副本），此时还不能删除 b2。
  const rep = exec.tick();
  assert.equal(rep.kind, 'replicate');
  if (rep.kind !== 'replicate') return;
  assert.equal(rep.action.target, 'b3');
  // 尚未追平：实际副本仍是 b1,b2，覆盖 d1,d2；下一次 tick 只会等待。
  assert.deepEqual(exec.getCurrent().p1, ['b1', 'b2']);
  const wait = exec.tick();
  assert.equal(wait.kind, 'await');
  assert.deepEqual(exec.getCurrent().p1, ['b1', 'b2'], '追平前不得删除旧副本');

  // 追平后才允许删除旧副本。
  adapter.succeed(rep.requestId);
  exec.runUntilWaiting();
  assert.deepEqual(exec.getCurrent().p1, ['b1', 'b3']);
  // 事件顺序：确认(b3) 先于 删除(b2)。
  const confirmIdx = exec.events.findIndex(
    (e) => e.type === 'replica-confirmed' && e.broker === 'b3',
  );
  const deleteIdx = exec.events.findIndex((e) => e.type === 'delete' && e.broker === 'b2');
  assert.ok(confirmIdx >= 0 && deleteIdx > confirmIdx, '新副本追平必须先于旧副本删除');
  exec.assertQuotasHold();
});
