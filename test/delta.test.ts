import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  CountingBloomSummary,
  SummaryReplica,
  bloomPositions,
  identityKey,
} from '../src/index.ts';
import type {
  BloomConfig,
  PeerSummaryState,
  PublishedRevision,
  SummaryDelta,
} from '../src/index.ts';

const CONFIG: BloomConfig = { size: 64, hashes: 4, seed: 42 };
const NEW_CONFIG: BloomConfig = { size: 256, hashes: 6, seed: 99 };

/** 枚举出两个命中完全相同位置集合（强碰撞）的主题。 */
function findCollidingTopics(config: BloomConfig): [string, string] {
  const seen = new Map<string, string>();
  for (let i = 0; i < 20000; i++) {
    const topic = `interest-${i}`;
    const key = bloomPositions(identityKey('', topic), config.size, config.hashes, config.seed)
      .sort((a, b) => a - b)
      .join(',');
    const other = seen.get(key);
    if (other !== undefined) {
      return [other, topic];
    }
    seen.set(key, topic);
  }
  throw new Error('未找到强碰撞主题，请扩大枚举范围');
}

/** 一个发送侧摘要 + 一个接收侧副本，返回便于操作的小工具。 */
function makePair() {
  const sender = new CountingBloomSummary(CONFIG);
  const replica = new SummaryReplica(sender.exportSnapshot());
  return { sender, replica };
}

/** 从基线取一份增量。 */
function deltaFrom(
  sender: CountingBloomSummary,
  from: PublishedRevision,
): SummaryDelta {
  return sender.exportDelta(from);
}

function targetOf(sender: CountingBloomSummary): PeerSummaryState {
  return sender.publishedState();
}

describe('计数 Bloom 摘要：已发布代次/修订的稀疏增量', () => {
  test('增量只包含实际变化的槽位，且可在接收侧精确重建对端向量', () => {
    const { sender, replica } = makePair();
    for (let i = 0; i < 20; i++) {
      sender.register('edge-a', `base/${i}`);
    }
    // 先把基线推进到当前，再只做一个主题的变更
    let result = replica.applyDelta(deltaFrom(sender, { generation: 0, revision: 0 }));
    assert.equal(result.status, 'applied');
    assert.equal(result.revision, 20);

    const before = sender.publishedRevision();
    sender.register('edge-b', 'fresh/topic');
    const delta = sender.exportDelta(before);

    const touched = delta.entries.length;
    assert.ok(touched > 0 && touched <= CONFIG.hashes, '增量只应触及该主题命中的少量槽位');
    assert.ok(touched < CONFIG.size, '增量远小于整份向量');

    result = replica.applyDelta(delta);
    assert.equal(result.status, 'applied');
    assert.equal(result.revision, sender.revision);
    assert.deepEqual(Array.from(replica.snapshotVector()), Array.from(sender.snapshotVector()));
    assert.equal(replica.hasSubscription('fresh/topic'), true);
  });

  test('重复应用同一增量不会重复扣减计数', () => {
    const { sender, replica } = makePair();
    sender.register('s', 'topic/keep');
    sender.register('s', 'topic/drop');
    replica.applyDelta(deltaFrom(sender, { generation: 0, revision: 0 }));
    assert.deepEqual(Array.from(replica.snapshotVector()), Array.from(sender.snapshotVector()));

    const base = sender.publishedRevision();
    sender.unregister('s', 'topic/drop');
    const removal = sender.exportDelta(base);

    const first = replica.applyDelta(removal);
    assert.equal(first.status, 'applied');
    assert.equal(first.revision, sender.revision);

    // 重复投递同一份撤销增量：必须忽略，计数不再被扣减
    const vectorAfterFirst = Array.from(replica.snapshotVector());
    const second = replica.applyDelta(removal);
    assert.equal(second.status, 'duplicate');
    assert.equal(second.applied, false);
    assert.deepEqual(Array.from(replica.snapshotVector()), vectorAfterFirst);
    assert.deepEqual(Array.from(replica.snapshotVector()), Array.from(sender.snapshotVector()));
    assert.equal(replica.hasSubscription('topic/keep'), true);
  });

  test('乱序到达的增量被拒绝且不做部分写入；补齐缺失增量后可继续', () => {
    const { sender, replica } = makePair();
    const baseline = sender.publishedRevision();

    sender.register('s1', 'seq/one'); // rev 1
    const d1 = sender.exportDelta(baseline, 1);
    sender.register('s2', 'seq/two'); // rev 2
    const d2 = sender.exportDelta({ generation: 0, revision: 1 }, 2);
    sender.unregister('s1', 'seq/one'); // rev 3
    const d3 = sender.exportDelta({ generation: 0, revision: 2 }, 3);

    // 先收到 d2（基线落后于本地）→ out_of_order，本地不变
    const beforeVector = Array.from(replica.snapshotVector());
    const r2 = replica.applyDelta(d2);
    assert.equal(r2.status, 'out_of_order');
    assert.deepEqual(Array.from(replica.snapshotVector()), beforeVector);

    // 再收到 d1（基线匹配）→ applied
    assert.equal(replica.applyDelta(d1).status, 'applied');
    // d3 现在基线超前（本地 rev1）→ out_of_order
    assert.equal(replica.applyDelta(d3).status, 'out_of_order');
    // d2 基线匹配（本地 rev1）→ applied，本地到 rev2
    assert.equal(replica.applyDelta(d2).status, 'applied');

    // 尚未收到 d3，本地落后于对端；一旦补齐即与对端一致
    assert.equal(replica.revision, 2);
    assert.equal(replica.applyDelta(d3).status, 'applied');
    assert.equal(replica.revision, sender.revision);
    assert.deepEqual(Array.from(replica.snapshotVector()), Array.from(sender.snapshotVector()));
  });

  test('增量与本地参数不匹配时拒绝，并可用整份摘要重新对齐', () => {
    const sender = new CountingBloomSummary(CONFIG);
    sender.register('s', 'a/topic');
    const replica = new SummaryReplica(sender.exportSnapshot());

    // 用同一代次但不同参数的伪造增量（例如参数被改动的链路）
    const wrongConfigDelta: SummaryDelta = {
      generation: sender.generationId,
      fromRevision: replica.revision,
      toRevision: replica.revision + 1,
      config: NEW_CONFIG,
      entries: [{ position: 0, delta: 1 }],
    };
    const rejected = replica.applyDelta(wrongConfigDelta);
    assert.equal(rejected.status, 'config_mismatch');
    assert.equal(rejected.applied, false);

    // 整份摘要重新对齐（同代次同参数、修订更新 → 整份替换并推进）
    sender.register('s', 'b/topic');
    const snap = replica.applySnapshot(sender.exportSnapshot());
    assert.equal(snap.applied, true);
    assert.deepEqual(Array.from(replica.snapshotVector()), Array.from(sender.snapshotVector()));
  });
});

describe('计数 Bloom 摘要：重建后参数改变的重新对齐', () => {
  test('代次/参数变化后稀疏增量被拒，整份摘要完成重对齐，路由恢复精确判断', () => {
    const sender = new CountingBloomSummary(CONFIG);
    sender.register('s', 'orders/eu');
    const replica = new SummaryReplica(sender.exportSnapshot());
    assert.equal(replica.isAligned(sender.publishedState()), true);

    // 对端重建并更换参数
    sender.startRebuild(NEW_CONFIG, { batchSize: 2 });
    for (let guard = 0; guard < 10_000; guard++) {
      const p = sender.stepRebuild();
      if (p.phase === 'drain' && p.remaining === 0 && p.pendingChanges === 0) {
        break;
      }
    }
    sender.publishRebuild();

    // 旧副本仍停留在旧代次：不可对齐
    assert.equal(replica.isAligned(sender.publishedState()), false);
    // 用旧基线生成增量会被明确拒绝
    assert.throws(
      () => sender.exportDelta({ generation: 0, revision: replica.revision }),
      /代次/,
    );

    // 接收侧用整份摘要重新对齐
    const aligned = replica.applySnapshot(sender.exportSnapshot());
    assert.equal(aligned.status, 'realigned');
    assert.equal(replica.generationId, sender.generationId);
    assert.deepEqual(replica.config, NEW_CONFIG);
    assert.equal(replica.isAligned(sender.publishedState()), true);

    // 重对齐后：命中的主题转发，无关主题按对齐结论排除
    const hit = replica.route('orders/eu', targetOf(sender));
    assert.equal(hit.outcome, 'forward_aligned');
    assert.equal(hit.forward, true);
    const miss = replica.route('totally/unrelated/topic', targetOf(sender));
    assert.equal(miss.outcome, 'exclude_aligned');
    assert.equal(miss.forward, false);
  });
});

describe('计数 Bloom 摘要：碰撞兴趣的乱序增量与保守转发', () => {
  test('两个碰撞兴趣先增后撤其一，调换增量顺序并补发整份摘要，另一兴趣全程可转发', () => {
    const [topicA, topicB] = findCollidingTopics(CONFIG);
    const posB = bloomPositions(identityKey('', topicB), CONFIG.size, CONFIG.hashes, CONFIG.seed);
    const sender = new CountingBloomSummary(CONFIG);
    // 接收侧从一份与发送侧一致的整份摘要起步
    const replica = new SummaryReplica(sender.exportSnapshot());

    // 记录“每个阶段”B 是否仍被转发：初始基线（空摘要）
    const checks: Array<{ stage: string; forward: boolean; aligned: boolean }> = [];
    const checkB = (stage: string) => {
      const decision = replica.route(topicB, targetOf(sender));
      checks.push({ stage, forward: decision.forward, aligned: decision.aligned });
      return decision;
    };

    // 阶段 1：兴趣 A 到达
    let base = sender.publishedRevision();
    sender.register('edge-1', topicA); // rev 1
    const deltaA = deltaFrom(sender, base);
    assert.equal(replica.applyDelta(deltaA).status, 'applied');
    checkB('A 已应用');

    // 阶段 2：碰撞兴趣 B 到达（与 A 命中完全相同槽位）——增量暂不投递
    base = sender.publishedRevision();
    sender.register('edge-2', topicB); // rev 2
    const deltaB = deltaFrom(sender, base);

    // 阶段 3：撤销 A
    const beforeRemoveA = sender.publishedRevision();
    sender.unregister('edge-1', topicA); // rev 3
    const deltaRemoveA = deltaFrom(sender, beforeRemoveA);

    // —— 调换到达顺序：本想先到 deltaB、再到 deltaRemoveA，
    // 实际先投递撤销 A：其基线 (rev2) 超前于本地基线 (rev1) → 拒绝，绝不误扣。
    const staleReplicaBefore = Array.from(replica.snapshotVector());
    const early = replica.applyDelta(deltaRemoveA);
    assert.equal(early.status, 'out_of_order');
    assert.equal(early.applied, false);
    assert.deepEqual(
      Array.from(replica.snapshotVector()),
      staleReplicaBefore,
      '乱序撤销不得改变本地向量',
    );
    // 此时本地落后于对端最新修订：未对齐 → 保守转发，B 仍须转发
    let decision = checkB('乱序撤销被拒（未对齐）');
    assert.equal(decision.aligned, false);
    assert.equal(decision.forward, true, '未对齐时必须保守转发，不能漏掉 B');
    assert.equal(decision.outcome, 'forward_conservative');

    // 乱序的 deltaB（基线 rev1 与本地 rev1 匹配）可以应用，但会停在 rev2，
    // 仍落后于对端 rev3；补发完整摘要后才彻底对齐。
    assert.equal(replica.applyDelta(deltaB).status, 'applied');
    assert.equal(replica.revision, 2);
    decision = checkB('B 增量到达后仍落后（未对齐）');
    assert.equal(decision.forward, true, '尚未收到撤销增量时必须保守转发');

    // 补发完整摘要，重新对齐到对端当前状态（只剩 B）
    const realign = replica.applySnapshot(sender.exportSnapshot());
    assert.equal(realign.applied, true);
    assert.equal(replica.revision, sender.revision);
    assert.deepEqual(Array.from(replica.snapshotVector()), Array.from(sender.snapshotVector()));

    // 重对齐后 B 仍被转发；碰撞使 A 产生假阳性（允许），但 B 零假阴性
    decision = checkB('补发整份摘要后');
    assert.equal(decision.aligned, true);
    assert.equal(decision.forward, true, 'B 是对端真实兴趣，任何时候都必须转发');
    assert.equal(decision.outcome, 'forward_aligned');

    // 碰撞下 B 的槽位保留一份贡献（撤销 A 只减 1，未把 B 清零）
    for (const pos of posB) {
      assert.equal(replica.snapshotVector()[pos], 1, '撤销 A 后碰撞槽位应保留 B 的一份贡献');
    }

    // 全程 B 的转发判断必须始终为 true
    for (const check of checks) {
      assert.equal(check.forward, true, `阶段「${check.stage}」漏掉了 B 的转发`);
    }
  });

  test('未对齐路由保守转发；对齐后按对端摘要精确排除', () => {
    const sender = new CountingBloomSummary(CONFIG);
    sender.register('edge', 'present/topic');
    const replica = new SummaryReplica(sender.exportSnapshot());

    // 发送侧又新增了一个主题，但增量尚未送达接收侧
    sender.register('edge', 'later/topic');
    const stale = replica.route('present/topic', targetOf(sender));
    assert.equal(stale.aligned, false);
    assert.equal(stale.outcome, 'forward_conservative');
    assert.equal(stale.forward, true);

    // 送达增量后对齐，对端确实没有的主题可被排除
    replica.applyDelta(sender.exportDelta(replica.publishedRevision()));
    assert.equal(replica.isAligned(sender.publishedState()), true);
    const absent = replica.route('absent/topic', targetOf(sender));
    assert.equal(absent.aligned, true);
    assert.equal(absent.outcome, 'exclude_aligned');
    assert.equal(absent.forward, false);
  });
});
