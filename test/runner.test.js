import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  RolloutRunner,
  RolloutStalledError,
  ScriptedAdapter,
  createManualClock,
} from '../src/index.js';
import { headlineSpec, independentSpec, capOneSpec, ok, fail } from '../test-support/fixtures.js';

describe('RolloutRunner — 失败隔离与卡点诊断（independent 场景）', () => {
  test('gA 的 a1 失败后：gA 剩余 a2 被下限卡死，无关的 gB 仍按优先序推进到 b2', async () => {
    const adapter = new ScriptedAdapter((batch, _ctx, callIndex) => {
      if (callIndex === 0) {
        assert.deepEqual(batch, ['a1', 'b1']);
        return [fail('a1', '冗余组 gA 健康检查失败'), ok('b1')];
      }
      if (callIndex === 1) {
        assert.deepEqual(batch, ['b2']);
        return [ok('b2')];
      }
      return batch.map((id) => ok(id));
    });

    const runner = new RolloutRunner(independentSpec, adapter);
    const result = await runner.run();

    assert.equal(result.status, 'stalled');
    assert.equal(result.stopReason, 'no-batch');
    assert.deepEqual(result.batches, [
      ['a1', 'b1'], // 首批跨两个互不相交的组
      ['b2'],       // a1 失败后，gB 不受影响继续推进
    ]);
    assert.equal(adapter.calls.length, 2);

    // 卡点报告精确到实例与组
    assert.deepEqual(result.report.blockedInstances.map((b) => b.id), ['a2']);
    const a2Block = result.report.blockedInstances[0];
    assert.deepEqual(a2Block.groups, ['gA']);
    assert.equal(a2Block.blockers.length, 1);
    assert.equal(a2Block.blockers[0].group, 'gA');
    assert.equal(a2Block.blockers[0].reason, 'min-ready');
    assert.equal(a2Block.blockers[0].readyBefore, 1); // 只剩 a2 自己就绪
    assert.equal(a2Block.blockers[0].readyAfter, 0);
    assert.equal(a2Block.blockers[0].minReady, 1);

    // 失败清单与终态
    assert.deepEqual(result.report.failures.map((f) => f.id), ['a1']);
    assert.equal(result.report.failures[0].groups[0], 'gA');
    assert.match(result.report.failures[0].error, /gA 健康检查失败/);
    assert.equal(runner.state.phase.b2, 'updated');
    assert.equal(runner.state.phase.a2, 'pending');
    assert.equal(runner.state.phase.a1, 'failed');

    // stall 事件已发出
    assert.ok(result.events.some((e) => e.type === 'stall'));
  });

  test('throwOnStall 时以 RolloutStalledError 携带同一份报告拒绝', async () => {
    const adapter = new ScriptedAdapter([
      [fail('a1'), ok('b1')],
      [ok('b2')],
    ]);
    const runner = new RolloutRunner(independentSpec, adapter, { throwOnStall: true });

    await assert.rejects(
      runner.run(),
      (err) => {
        assert.ok(err instanceof RolloutStalledError);
        assert.equal(err.code, 'ROLLOUT_STALLED');
        assert.equal(err.report.blockedInstances[0].id, 'a2');
        return true;
      },
    );
  });

  test('值班员 mark-ready 恢复失败实例后再次 run() 可收敛到 completed', async () => {
    const adapter = new ScriptedAdapter((batch, _ctx, callIndex) => {
      if (callIndex === 0) return [fail('a1'), ok('b1')];
      if (callIndex === 1) return [ok('b2')];
      return batch.map((id) => ok(id));
    });
    const runner = new RolloutRunner(independentSpec, adapter);

    const stalled = await runner.run();
    assert.equal(stalled.status, 'stalled');

    // 值班员确认 a1 已人工恢复（重新计入 gA 就绪名额）
    runner.applyOperatorAction({ type: 'mark-ready', ids: ['a1'] });
    const done = await runner.run();

    assert.equal(done.status, 'completed');
    assert.deepEqual(done.batches, [['a1', 'b1'], ['b2'], ['a2']]);
    assert.deepEqual(runner.state.phase, {
      a1: 'updated',
      a2: 'updated',
      b1: 'updated',
      b2: 'updated',
    });
    assert.equal(adapter.calls[2].batch[0], 'a2');
    assert.ok(done.events.some((e) => e.type === 'complete'));
  });
});

describe('RolloutRunner — 部分回执、跨轮状态与可控时钟（headline）', () => {
  test('回执只确认部分恢复时，下一批按新状态与在途计数规划，迟到回执后续应用', async () => {
    const clock = createManualClock(1000);
    const events = [];
    const adapter = new ScriptedAdapter((batch, ctx, callIndex) => {
      ctx.clock.advance(500); // 可控时钟：每批模拟 500ms
      if (callIndex === 0) {
        // b2 缺席回执 -> 保持 updating；a1 失败
        return [fail('a1', '健康检查失败'), ok('a2'), ok('b1')];
      }
      if (callIndex === 1) {
        // x 恢复；同时带回 b2 的迟到回执
        return [ok('x'), ok('b2', { note: '迟到回执' })];
      }
      if (callIndex === 2) return [ok('a3')];
      return batch.map((id) => ok(id)); // 值班 requeue a1 后的重试
    });

    const runner = new RolloutRunner(headlineSpec, adapter, {
      clock,
      onEvent: (e) => events.push(e),
    });

    const result = await runner.run();
    assert.equal(result.status, 'stalled');
    assert.deepEqual(result.batches, [
      ['a1', 'a2', 'b1', 'b2'],
      ['x'],
      ['a3'],
    ]);

    // 第 1 轮规划时 b2 仍在途，rg-b 在途计数为 1（x 入选后并行恰好 = 上限 2）
    const planRound1 = events.find((e) => e.type === 'plan' && e.round === 1);
    assert.ok(planRound1, '应存在 round=1 的 plan 事件');
    assert.equal(planRound1.plan.groupStatus['rg-b'].updating, 1);
    assert.deepEqual(planRound1.plan.batch, ['x']);

    // 下发瞬间整批已迁移为 updating（适配器上下文可见）
    assert.equal(adapter.calls[0].ctx.state.phase.a1, 'updating');
    assert.equal(adapter.calls[0].ctx.state.phase.b2, 'updating');
    assert.equal(adapter.calls[0].ctx.round, 0);

    // 时钟时间戳随适配器内 advance 推进：回执事件依次落在 1500/2000/2500
    const receiptAts = events.filter((e) => e.type === 'receipts').map((e) => e.at);
    assert.deepEqual(receiptAts, [1500, 2000, 2500]);

    // 迟到回执已应用
    assert.equal(runner.state.phase.b2, 'updated');
    assert.equal(runner.state.phase.x, 'updated');
    assert.equal(runner.state.phase.a3, 'updated');
    assert.equal(runner.state.phase.a1, 'failed');
    assert.deepEqual(result.report.failures.map((f) => f.id), ['a1']);

    // 值班 requeue a1 -> 再次运行 -> 第 4 批 [a1] 成功 -> completed
    runner.applyOperatorAction({ type: 'requeue', ids: ['a1'] });
    const done = await runner.run();
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.batches.at(-1), ['a1']);
    assert.equal(adapter.calls.length, 4);
    assert.deepEqual(runner.state.phase, {
      a1: 'updated',
      a2: 'updated',
      a3: 'updated',
      b1: 'updated',
      b2: 'updated',
      x: 'updated',
    });
  });

  test('适配器完全不回回执时，在途实例占满并行上限，规划给出 max-parallel 卡点', async () => {
    const adapter = new ScriptedAdapter(() => []);
    const runner = new RolloutRunner(capOneSpec, adapter);

    const result = await runner.run();
    assert.equal(result.status, 'stalled');
    assert.deepEqual(result.batches, [['p1']]);
    assert.deepEqual(result.report.stillUpdating.map((x) => x.id), ['p1']);
    assert.deepEqual(result.report.blockedInstances.map((b) => b.id), ['p2', 'p3']);
    assert.equal(result.report.blockedInstances[0].blockers[0].reason, 'max-parallel');

    // 值班确认 p1 已恢复并更换为正常回执适配器后，后续批次逐批完成
    runner.applyOperatorAction({ type: 'mark-ready', ids: ['p1'] });
    runner.adapter = new ScriptedAdapter((batch) => batch.map((id) => ok(id)));
    const done = await runner.run();
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.batches, [['p1'], ['p2'], ['p3']]);
  });

  test('缺少 pushBatch 的适配器在构造时即报错', () => {
    assert.throws(() => new RolloutRunner(headlineSpec, {}), /pushBatch/);
    assert.throws(() => new RolloutRunner(headlineSpec, null), /adapter/);
  });
});
