import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  createInitialState,
  markDispatched,
  applyReceipts,
  planBatch,
  evaluateCandidate,
  formatBlockedReport,
  PHASE,
} from '../src/index.js';
import {
  headlineSpec,
  floorLockSpec,
  capOneSpec,
  crossCouplingSpec,
  rolling3Spec,
} from '../test-support/fixtures.js';

describe('planBatch — 就绪下限', () => {
  test('3 节点组下限 2：每批最多 1 个，恢复后名额回流，逐批推进', () => {
    let state = createInitialState(rolling3Spec);

    const p1 = planBatch(state, rolling3Spec);
    assert.deepEqual(p1.batch, ['n1']);
    assert.equal(p1.stalled, false);
    // n2 被本批已选 n1 挤占后违反下限：3 - 2 = 1 < 2
    const n2Decision = p1.decisions.find((d) => d.id === 'n2');
    assert.equal(n2Decision.selected, false);
    assert.equal(n2Decision.blockers[0].reason, 'min-ready');
    assert.equal(n2Decision.blockers[0].group, 'r');
    assert.equal(n2Decision.blockers[0].readyAfter, 1);
    assert.equal(n2Decision.blockers[0].deficit, 1);
    // 但 n2 单独进入在当前状态下可行（硬卡点列表为空）
    assert.deepEqual(p1.blocked, []);

    // n1 回执恢复 -> 重新计入就绪
    state = applyReceipts(markDispatched(state, p1.batch), [{ instanceId: 'n1', ok: true }]);
    const p2 = planBatch(state, rolling3Spec);
    assert.deepEqual(p2.batch, ['n2']);
    assert.equal(p2.groupStatus.r.ready, 3);

    state = applyReceipts(markDispatched(state, p2.batch), [{ instanceId: 'n2', ok: true }]);
    const p3 = planBatch(state, rolling3Spec);
    assert.deepEqual(p3.batch, ['n3']);

    state = applyReceipts(markDispatched(state, p3.batch), [{ instanceId: 'n3', ok: true }]);
    const p4 = planBatch(state, rolling3Spec);
    assert.equal(p4.allUpdated, true);
    assert.deepEqual(p4.batch, []);
  });

  test('下限等于组规模时：任何实例都无法单独进入，输出逐实例卡点组', () => {
    const state = createInitialState(floorLockSpec);
    const plan = planBatch(state, floorLockSpec);

    assert.deepEqual(plan.batch, []);
    assert.equal(plan.stalled, true);
    assert.equal(plan.blocked.length, 2);

    const byId = Object.fromEntries(plan.blocked.map((b) => [b.id, b]));
    for (const id of ['a', 'b']) {
      assert.equal(byId[id].blockers.length, 1);
      const blocker = byId[id].blockers[0];
      assert.equal(blocker.reason, 'min-ready');
      assert.equal(blocker.group, 'g');
      assert.equal(blocker.minReady, 2);
      assert.equal(blocker.readyBefore, 2);
      assert.equal(blocker.readyAfter, 1);
      assert.equal(blocker.deficit, 1);
      assert.match(blocker.message, /要求至少保持 2 个就绪/);
    }

    const text = formatBlockedReport(plan);
    assert.match(text, /无法继续推进，2 个实例/);
    assert.match(text, /实例 a/);
    assert.match(text, /\[min-ready\] 组 g/);
  });
});

describe('planBatch — 并行上限', () => {
  test('maxParallel=2 时按优先序取前两个，第三个被 max-parallel 卡住', () => {
    const spec = {
      priorityOrder: ['a', 'b', 'c', 'd'],
      instances: ['a', 'b', 'c', 'd'].map((id) => ({ id, groups: ['g'] })),
      groups: { g: { minReady: 0, maxParallel: 2 } },
    };
    const plan = planBatch(createInitialState(spec), spec);
    assert.deepEqual(plan.batch, ['a', 'b']);
    const c = plan.decisions.find((d) => d.id === 'c');
    assert.equal(c.selected, false);
    assert.equal(c.blockers[0].reason, 'max-parallel');
    assert.equal(c.blockers[0].maxParallel, 2);
    assert.equal(c.blockers[0].updatingAfter, 3);
    assert.equal(c.blockers[0].excess, 1);
  });

  test('上一批未回执的在途实例占用并行名额：新候选被 max-parallel 硬卡住', () => {
    let state = createInitialState(capOneSpec);
    state = markDispatched(state, ['p1']); // p1 已下发但没有任何回执

    const plan = planBatch(state, capOneSpec);
    assert.deepEqual(plan.batch, []);
    assert.equal(plan.stalled, true);
    assert.equal(plan.groupStatus.g.updating, 1);

    const p2 = plan.blocked.find((b) => b.id === 'p2');
    assert.ok(p2, 'p2 应出现在硬卡点列表');
    assert.equal(p2.blockers[0].reason, 'max-parallel');
    assert.equal(p2.blockers[0].updatingBefore, 1);
    assert.equal(p2.blockers[0].updatingAfter, 2);

    // p1 仍在途但不是候选（不会被重复下发）
    assert.deepEqual(plan.pending, ['p2', 'p3']);
  });
});

describe('planBatch — 一个实例属于两个组', () => {
  test('跨组实例择取时同时校验两组约束；贪心跳过可同时给出两个卡点组', () => {
    const plan = planBatch(createInitialState(crossCouplingSpec), crossCouplingSpec);

    // 优先序 a(g1)、c(g2) 互不相交，可同批；x 加入后两组并行数都到 2 > 上限 1
    assert.deepEqual(plan.batch, ['a', 'c']);

    const xDecision = plan.decisions.find((d) => d.id === 'x');
    assert.equal(xDecision.selected, false);
    assert.deepEqual(xDecision.blockers.map((b) => [b.group, b.reason]).sort(), [
      ['g1', 'max-parallel'],
      ['g2', 'max-parallel'],
    ]);

    // 初始空状态下 x 单独更新对两组都可行，所以它不是“硬卡点”，只是本批优先级/容量下未入选
    assert.deepEqual(plan.blocked, []);
  });

  test('headline 场景首批严格按优先序贪心，x 因 rg-a 双约束落选，低优先的 rg-b 实例仍入选', () => {
    const plan = planBatch(createInitialState(headlineSpec), headlineSpec);
    assert.deepEqual(plan.batch, ['a1', 'a2', 'b1', 'b2']);

    const x = plan.decisions.find((d) => d.id === 'x');
    assert.equal(x.selected, false);
    assert.deepEqual(x.blockers.map((b) => `${b.group}:${b.reason}`).sort(), [
      'rg-a:max-parallel',
      'rg-a:min-ready',
    ]);

    const b1 = plan.decisions.find((d) => d.id === 'b1');
    assert.equal(b1.selected, true);
    const b2 = plan.decisions.find((d) => d.id === 'b2');
    assert.equal(b2.selected, true);

    // 批后投影断言：每个组都守住下限、不超并行
    const projected = projectBatch(plan, headlineSpec);
    assert.ok(projected['rg-a'].readyAfter >= headlineSpec.groups['rg-a'].minReady);
    assert.ok(projected['rg-a'].updatingAfter <= headlineSpec.groups['rg-a'].maxParallel);
    assert.ok(projected['rg-b'].readyAfter >= headlineSpec.groups['rg-b'].minReady);
    assert.ok(projected['rg-b'].updatingAfter <= headlineSpec.groups['rg-b'].maxParallel);
  });

  test('失败实例占用名额后，同批叠加约束使低优先候选跳过并带具体计数', () => {
    // 手工构造 headline 第 2 轮附近的状态：a1 失败，a2/b1 更新，b2 在途，x/a3 pending
    let state = createInitialState(headlineSpec);
    state = markDispatched(state, ['a1', 'a2', 'b1', 'b2']);
    state = applyReceipts(state, [
      { instanceId: 'a1', ok: false, error: 'boom' },
      { instanceId: 'a2', ok: true },
      { instanceId: 'b1', ok: true },
      // b2 无回执 -> updating
    ]);

    const plan = planBatch(state, headlineSpec);
    // x 仍可入选（rg-b 已有 b2 在途，x 之后并行恰为上限 2；rg-a 失败的 a1 占掉一个名额，
    // 但 a2/x/a3 三个就绪，x 离开后剩 2 = 下限）
    assert.deepEqual(plan.batch, ['x']);

    // a3 叠加到 x 之后会让 rg-a 本批 2 个成员离开 -> 就绪 3-2=1 < 2 -> 决策级 min-ready 卡点
    const a3 = plan.decisions.find((d) => d.id === 'a3');
    assert.equal(a3.selected, false);
    const a3Blocker = a3.blockers.find((b) => b.group === 'rg-a' && b.reason === 'min-ready');
    assert.ok(a3Blocker);
    assert.equal(a3Blocker.readyBefore, 3);
    assert.equal(a3Blocker.batchSizeInGroup, 2);
    assert.equal(a3Blocker.readyAfter, 1);
    assert.equal(a3Blocker.deficit, 1);

    // 但 a3 在“当前状态下单独进入”仍满足下限（3 个就绪去掉 1 个剩 2），
    // 所以它不是硬卡点；等 x 回执恢复后的下一轮自然可以推进。
    assert.deepEqual(plan.blocked, []);
  });
});

describe('evaluateCandidate 边界', () => {
  test('未知实例 id 抛出错误', () => {
    assert.throws(() => evaluateCandidate(createInitialState(floorLockSpec), floorLockSpec, 'nope'), /未知实例/);
  });

  test('minReady=0 且无在途时，任何单实例都可行', () => {
    const spec = {
      instances: [{ id: 'a', groups: ['g'] }],
      groups: { g: { minReady: 0, maxParallel: 1 } },
    };
    assert.deepEqual(evaluateCandidate(createInitialState(spec), spec, 'a'), []);
  });

  test('规划结果不修改输入状态（纯函数）', () => {
    const state = createInitialState(headlineSpec);
    const snapshot = JSON.stringify(state);
    planBatch(state, headlineSpec);
    evaluateCandidate(state, headlineSpec, 'x', ['a1']);
    assert.equal(JSON.stringify(state), snapshot);
    assert.equal(state.phase.a1, PHASE.PENDING);
  });
});

/** 依据 plan.batch 计算批后各组投影，供断言“全体进入更新后仍保名额”。 */
function projectBatch(plan, spec) {
  const result = {};
  for (const [gid, gs] of Object.entries(spec.groups)) {
    const members = spec.instances.filter((i) => i.groups.includes(gid)).map((i) => i.id);
    const inBatch = plan.batch.filter((id) => members.includes(id)).length;
    const status = plan.groupStatus[gid];
    result[gid] = {
      readyAfter: status.ready - inBatch,
      updatingAfter: status.updating + inBatch,
    };
  }
  return result;
}
