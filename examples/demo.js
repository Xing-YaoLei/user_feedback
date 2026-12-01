#!/usr/bin/env node
/**
 * 端到端演示：headline 场景。
 *
 * 故事线（覆盖题面全部要点）：
 *  - 6 个实例、2 个冗余组，x 同时属于 rg-a 与 rg-b；
 *  - 严格按 priorityOrder 贪心择批，同批受两组“就绪下限 + 并行上限”约束；
 *  - 第 1 批回执只确认部分恢复：a2/b1 恢复，a1 失败，b2 无回执（仍在途）；
 *  - 第 2 批按新状态规划：x 跨两组仍可进入（rg-b 还要为在途的 b2 留并行名额），
 *    并带回 b2 的迟到回执；与失败实例 a1 同组但已恢复的 a2/x 让 rg-a 仍有推进空间，
 *    而 rg-b 的推进不受 a1 失败影响；
 *  - 第 3 批更新 a3；此时只剩失败的 a1，运行器给出卡点/失败报告；
 *  - 值班员 requeue a1 后再次 run()，适配器返回成功回执，全量完成。
 *
 * 运行: npm run demo
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

import { RolloutRunner, ScriptedAdapter, createManualClock, formatBlockedReport } from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const spec = JSON.parse(await readFile(join(here, 'spec-headline.json'), 'utf8'));

const clock = createManualClock(1_764_000_000_000);
const ts = () => new Date(clock.now()).toISOString();

function log(line) {
  console.log(line);
}

const adapter = new ScriptedAdapter((batch, ctx, callIndex) => {
  ctx.clock.advance(12_000); // 模拟每批推送/回执耗时，时间戳可控
  log(`[${ts()}] 适配器下发第 ${callIndex + 1} 批: [${batch.join(', ')}]`);

  if (callIndex === 0) {
    // 部分回执：只有 3 条终态回执，b2 缺席（保持 updating）
    return [
      { instanceId: 'a1', ok: false, error: '健康检查失败：推送后 30s 未恢复就绪', at: ctx.clock.now() },
      { instanceId: 'a2', ok: true, at: ctx.clock.now() },
      { instanceId: 'b1', ok: true, at: ctx.clock.now() },
    ];
  }
  if (callIndex === 1) {
    // x 本批恢复；同时送上一批 b2 的迟到恢复回执
    return [
      { instanceId: 'x', ok: true, at: ctx.clock.now() },
      { instanceId: 'b2', ok: true, note: '迟到回执', at: ctx.clock.now() },
    ];
  }
  if (callIndex === 2) {
    return [{ instanceId: 'a3', ok: true, at: ctx.clock.now() }];
  }
  if (callIndex === 3) {
    // 值班员修复 a1 后重新入队，本次重试成功
    return [{ instanceId: 'a1', ok: true, note: '值班员修复后重试成功', at: ctx.clock.now() }];
  }
  return [];
});

const runner = new RolloutRunner(spec, adapter, {
  clock,
  onEvent(event) {
    if (event.type === 'plan') {
      const p = event.plan;
      log(`[${ts()}] 规划轮次 ${event.round}: 本批 = [${p.batch.join(', ')}]`);
      for (const d of p.decisions.filter((d) => !d.selected)) {
        const reasons = d.blockers.map((b) => `${b.group}:${b.reason}`).join('; ');
        log(`           跳过 ${d.id}（本批约束）: ${reasons}`);
      }
      if (p.blocked.length > 0) {
        log(`           硬卡点（当前状态单独也无法推进）:\n${formatBlockedReport({ blocked: p.blocked, batch: p.batch })}`);
      }
    } else if (event.type === 'receipts') {
      const summary = event.receipts.map((r) => `${r.instanceId}=${r.ok ? '恢复' : '失败'}`).join(', ');
      log(`[${ts()}] 收到回执: ${summary || '(无)'}`);
    } else if (event.type === 'stall') {
      log(`[${ts()}] 流程暂停，等待值班处理:`);
      log(formatBlockedReport({ blocked: event.report.blockedInstances, batch: [] }));
      for (const f of event.report.failures) {
        log(`  失败实例 ${f.id}（组 ${f.groups.join('+')}）: ${f.error}`);
      }
    } else if (event.type === 'operator') {
      log(`[${ts()}] 值班操作: ${event.action.type} [${event.action.ids.join(', ')}]`);
    } else if (event.type === 'complete') {
      log(`[${ts()}] 全部实例已恢复，下发完成 ✅`);
    }
  },
});

log('=== 配置推送分批下发演示（headline 场景）===');
log(`优先顺序: ${spec.priorityOrder.join(' > ')}`);
log('');

const first = await runner.run();
assert.equal(first.status, 'stalled', '首轮编排应在 a1 失败后停在待处理状态');
assert.deepEqual(first.batches, [
  ['a1', 'a2', 'b1', 'b2'],
  ['x'],
  ['a3'],
]);
assert.deepEqual(first.report.failures.map((f) => f.id), ['a1']);
assert.equal(runner.state.phase.b2, 'updated', 'b2 的迟到回执应已在第 2 轮应用');
assert.equal(runner.state.phase.x, 'updated');

log('');
log('--- 值班员根据卡点/失败报告处理：将 a1 重新入队重试 ---');
runner.applyOperatorAction({ type: 'requeue', ids: ['a1'] });

const second = await runner.run();
assert.equal(second.status, 'completed', '重试后应全部完成');
assert.deepEqual(second.batches.at(-1), ['a1']);
assert.deepEqual(runner.state.phase, {
  a1: 'updated',
  a2: 'updated',
  a3: 'updated',
  b1: 'updated',
  b2: 'updated',
  x: 'updated',
});
assert.equal(adapter.calls.length, 4);

log('');
log('=== 演示通过：批次序列 ===');
for (const [i, batch] of runner.rounds.entries()) {
  log(`  批次 ${i + 1}: [${batch.batch.join(', ')}]`);
}
