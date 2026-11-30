import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CountingBloomSummary, SummaryReplica } from '../src/index.ts';
import type { BloomConfig } from '../src/index.ts';

const OLD_CONFIG: BloomConfig = { size: 32, hashes: 3, seed: 1 };
const NEW_CONFIG: BloomConfig = { size: 128, hashes: 5, seed: 99 };

/** 推进重建到可发布状态。 */
function runToDrained(summary: CountingBloomSummary): void {
  for (let guard = 0; guard < 10_000; guard++) {
    const p = summary.stepRebuild();
    if (p.phase === 'drain' && p.remaining === 0 && p.pendingChanges === 0) {
      return;
    }
    if (p.phase === 'aborted') {
      throw new Error(`重建意外中止: ${p.abortReason ?? ''}`);
    }
  }
  throw new Error('重建推进超过保护步数仍未完成');
}

describe('计数 Bloom 摘要：增量与分步重建协作', () => {
  test('重建期间增量仍按当前代次产生；发布后新代次修订从 0 开始', () => {
    const sender = new CountingBloomSummary(OLD_CONFIG);
    sender.register('s', 'pre/topic'); // rev 1
    const replica = new SummaryReplica(sender.exportSnapshot());
    assert.equal(replica.revision, 1);

    sender.startRebuild(NEW_CONFIG, { batchSize: 2 });
    // 重建期间登记：当前代次继续产生修订，查询与增量仍走旧代次
    const before = sender.publishedRevision();
    sender.register('s', 'during/rebuild');
    const delta = sender.exportDelta(before);
    assert.equal(delta.generation, 0, '重建期间增量仍属于旧代次');
    assert.deepEqual(delta.config, OLD_CONFIG);
    assert.equal(replica.applyDelta(delta).status, 'applied');
    assert.equal(replica.revision, sender.revision);

    runToDrained(sender);
    const info = sender.publishRebuild();
    assert.equal(info.generation, 1);
    // 新代次是一个全新的发布序列，修订从 0 开始
    const published = sender.publishedRevision();
    assert.equal(published.generation, 1);
    assert.equal(published.revision, 0);
    assert.deepEqual(sender.config, NEW_CONFIG);
  });

  test('发布后旧代次增量无法生成，接收侧用整份摘要切换代次', () => {
    const sender = new CountingBloomSummary(OLD_CONFIG);
    sender.register('s', 'orders/eu');
    const replica = new SummaryReplica(sender.exportSnapshot());
    const oldBaseline = sender.publishedRevision();

    sender.startRebuild(NEW_CONFIG, { batchSize: 2 });
    runToDrained(sender);
    sender.publishRebuild();

    // 旧代次基线在新代次上不可生成增量
    assert.equal(sender.canExportDelta(oldBaseline), false);
    assert.throws(() => sender.exportDelta(oldBaseline), /代次/);

    // 接收侧仍停留在旧代次，路由必须保守转发
    const stale = replica.route('orders/eu', sender.publishedState());
    assert.equal(stale.aligned, false);
    assert.equal(stale.forward, true);
    assert.equal(stale.outcome, 'forward_conservative');

    // 整份摘要重对齐后恢复精确判断
    const aligned = replica.applySnapshot(sender.exportSnapshot());
    assert.equal(aligned.status, 'realigned');
    assert.equal(replica.generationId, 1);
    assert.equal(replica.isAligned(sender.publishedState()), true);
    assert.equal(replica.route('orders/eu', sender.publishedState()).outcome, 'forward_aligned');
  });

  test('同代次内参数变化（模拟链路参数被改）：增量拒绝而整份摘要重对齐', () => {
    const sender = new CountingBloomSummary(OLD_CONFIG);
    sender.register('s', 'a');
    const replica = new SummaryReplica(sender.exportSnapshot());

    // 伪造“同代次但参数不同”的增量
    const before = sender.publishedRevision();
    sender.register('s', 'b');
    const delta = sender.exportDelta(before);
    const tampered = { ...delta, config: NEW_CONFIG };
    assert.equal(replica.applyDelta(tampered).status, 'config_mismatch');

    // 未对齐时保守转发
    assert.equal(replica.route('a', sender.publishedState()).forward, true);
    assert.equal(replica.isAligned(sender.publishedState()), false);

    // 整份摘要（即使代次相同但参数不同）完成替换并对齐
    const realigned = replica.applySnapshot({
      generation: sender.generationId,
      revision: sender.revision,
      config: NEW_CONFIG,
      counts: Array.from({ length: NEW_CONFIG.size }, () => 0),
    });
    assert.equal(realigned.status, 'realigned');
    assert.deepEqual(replica.config, NEW_CONFIG);
    assert.ok(replica.publishedRevision().revision >= 0);
  });
});
