import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  CountingBloomSummary,
  SummaryReplica,
  bloomPositions,
  identityKey,
} from '../src/index.ts';
import type { BloomConfig, SummaryDelta } from '../src/index.ts';

const CONFIG: BloomConfig = { size: 128, hashes: 4, seed: 7 };

/** 确定性伪随机数（mulberry32）。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('计数 Bloom 摘要：增量协议健壮性', () => {
  test('随机交错登记/撤销：逐修订增量按序应用后副本与发送侧逐项一致', () => {
    const rand = mulberry32(20261201);
    const sender = new CountingBloomSummary(CONFIG);
    const replica = new SummaryReplica(sender.exportSnapshot());
    const subscribers = ['a', 'b', 'c'];
    const topics = Array.from({ length: 10 }, (_, i) => `stress/${i}`);

    for (let step = 0; step < 1500; step++) {
      const sub = subscribers[Math.floor(rand() * subscribers.length)];
      const topic = topics[Math.floor(rand() * topics.length)];
      const before = sender.publishedRevision();
      if (rand() < 0.55) {
        sender.register(sub, topic);
      } else {
        sender.unregister(sub, topic);
      }
      if (sender.revision === before.revision) {
        // 无实际变化：不产生修订，也不应有增量
        continue;
      }
      const delta = sender.exportDelta(before);
      const applied = replica.applyDelta(delta);
      assert.equal(applied.status, 'applied', `第 ${step} 步增量未被应用`);
      assert.equal(replica.revision, sender.revision);
    }

    assert.deepEqual(Array.from(replica.snapshotVector()), Array.from(sender.snapshotVector()));
    assert.equal(replica.isAligned(sender.publishedState()), true);
    for (const topic of topics) {
      // 只检查零假阴性方向：发送侧真实有订阅时副本必须判有
      if (sender.subscriberCount(topic) > 0) {
        assert.equal(replica.hasSubscription(topic), true, `副本漏判有效主题 ${topic}`);
      }
    }
  });

  test('重复投递与乱序投递混合：副本最终收敛且从不负计数', () => {
    const rand = mulberry32(424242);
    const sender = new CountingBloomSummary(CONFIG);
    const replica = new SummaryReplica(sender.exportSnapshot());

    // 先构造一串单步增量，随后以乱序 + 重复的方式投递
    const deltas: SummaryDelta[] = [];
    for (let i = 0; i < 200; i++) {
      const before = sender.publishedRevision();
      const topic = `perm/${Math.floor(rand() * 8)}`;
      if (rand() < 0.6) {
        sender.register(`s${Math.floor(rand() * 3)}`, topic);
      } else {
        sender.unregister(`s${Math.floor(rand() * 3)}`, topic);
      }
      if (sender.revision > before.revision) {
        deltas.push(sender.exportDelta(before));
      }
    }

    // 打乱投递顺序，并随机重复投递若干条目
    const order = deltas.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }

    let duplicates = 0;
    let outOfOrder = 0;
    let applied = 0;
    for (const idx of order) {
      const delta = deltas[idx];
      const result = replica.applyDelta(delta);
      if (result.status === 'duplicate') {
        duplicates += 1;
      } else if (result.status === 'out_of_order') {
        outOfOrder += 1;
      } else if (result.status === 'applied') {
        applied += 1;
      } else {
        assert.fail(`意外状态 ${result.status}: ${result.reason ?? ''}`);
      }
      // 任何状态下都不得出现负计数
      for (const count of replica.snapshotVector()) {
        assert.ok(count >= 0, '副本计数绝不能为负');
      }
      if (rand() < 0.3) {
        const repeat = replica.applyDelta(delta);
        assert.ok(repeat.status === 'duplicate' || repeat.status === 'applied' || repeat.status === 'out_of_order');
      }
    }
    assert.ok(duplicates + outOfOrder > 0, '乱序投递应至少产生一次重复或乱序拒绝');

    // 乱序投递可能让副本停在中间修订；补一份整份摘要必然收敛
    const snap = replica.applySnapshot(sender.exportSnapshot());
    assert.ok(snap.status === 'applied' || snap.status === 'duplicate');
    assert.deepEqual(Array.from(replica.snapshotVector()), Array.from(sender.snapshotVector()));
    assert.equal(replica.isAligned(sender.publishedState()), true);
    assert.ok(applied > 0);
  });

  test('跨多个修订的增量合并并抵消：+1 后又 -1 的位置不出现在增量里', () => {
    const sender = new CountingBloomSummary(CONFIG);
    const baseline = sender.publishedRevision();
    sender.register('s', 'transient/topic'); // +1
    sender.unregister('s', 'transient/topic'); // -1，净变化为零
    sender.register('s', 'stable/topic');

    const delta = sender.exportDelta(baseline);
    const stablePositions = new Set(
      bloomPositions(identityKey('', 'stable/topic'), CONFIG.size, CONFIG.hashes, CONFIG.seed),
    );
    for (const entry of delta.entries) {
      assert.ok(stablePositions.has(entry.position), `不应包含已抵消位置 ${entry.position}`);
      assert.equal(entry.delta, 1);
    }
    assert.equal(delta.entries.length, stablePositions.size);
    assert.equal(delta.fromRevision, 0);
    assert.equal(delta.toRevision, 3);
  });

  test('非法结构被拒绝且不改变本地状态（越界、零变化、重复位置、长度不符）', () => {
    const sender = new CountingBloomSummary(CONFIG);
    sender.register('s', 'x');
    const replica = new SummaryReplica(sender.exportSnapshot());
    const before = Array.from(replica.snapshotVector());

    const base = { generation: 0, fromRevision: 0, toRevision: 1, config: { ...CONFIG } };
    const cases: SummaryDelta[] = [
      { ...base, entries: [{ position: CONFIG.size, delta: 1 }] } as SummaryDelta,
      { ...base, entries: [{ position: 0, delta: 0 }] } as SummaryDelta,
      { ...base, entries: [{ position: 1, delta: 1 }, { position: 1, delta: 1 }] } as SummaryDelta,
      { ...base, entries: [{ position: -1, delta: 1 }] } as SummaryDelta,
    ];
    for (const delta of cases) {
      const result = replica.applyDelta(delta);
      assert.equal(result.status, 'invalid');
      assert.equal(result.applied, false);
      assert.deepEqual(Array.from(replica.snapshotVector()), before);
    }

    // 整份摘要长度与容量不符 → invalid
    const badSnapshot = replica.exportSnapshot();
    badSnapshot.counts = badSnapshot.counts.slice(0, -1);
    assert.equal(replica.applySnapshot(badSnapshot).status, 'invalid');
    // 负计数 → invalid
    const negative = replica.exportSnapshot();
    negative.counts[0] = -1;
    assert.equal(replica.applySnapshot(negative).status, 'invalid');
    assert.deepEqual(Array.from(replica.snapshotVector()), before);
  });

  test('会下溢的增量被整体拒绝，绝不部分写入', () => {
    const sender = new CountingBloomSummary(CONFIG);
    sender.register('s', 'once');
    const replica = new SummaryReplica(sender.exportSnapshot());
    // 副本从发送侧当前快照起步，已处于同一修订；伪造增量的基线与之对齐，
    // 从而真正走到下溢检查。

    // 伪造一份“撤销尚未存在的贡献”的增量：先触及一个正常槽位，再触及会下溢的槽位
    const positions = bloomPositions(identityKey('', 'never'), CONFIG.size, CONFIG.hashes, CONFIG.seed);
    const entries = [{ position: 0, delta: 1 }, ...positions.map((p) => ({ position: p, delta: -1 }))];
    // 去重并保持首项
    const seen = new Set<number>();
    const unique = entries.filter((e) => {
      if (seen.has(e.position)) {
        return false;
      }
      seen.add(e.position);
      return true;
    });
    const delta: SummaryDelta = {
      generation: 0,
      fromRevision: replica.revision,
      toRevision: replica.revision + 1,
      config: { ...CONFIG },
      entries: unique,
    };
    const before = Array.from(replica.snapshotVector());
    const result = replica.applyDelta(delta);
    assert.equal(result.status, 'underflow');
    assert.equal(result.applied, false);
    assert.deepEqual(Array.from(replica.snapshotVector()), before, '拒绝时不得有任何部分写入');
  });

  test('基线超出裁剪历史窗口时明确拒绝，提示改用整份摘要', () => {
    const sender = new CountingBloomSummary(CONFIG);
    // 制造超过保留窗口的修订数（MAX_REVISION_HISTORY = 2048）
    for (let i = 0; i < 2100; i++) {
      const topic = `hist/${i}`;
      sender.register(`s${i}`, topic);
      sender.unregister(`s${i}`, topic);
    }
    assert.ok(sender.revision > 2048);
    assert.ok(sender.revisionHistoryFloor > 0, '旧历史应已被裁剪');
    assert.equal(sender.canExportDelta({ generation: 0, revision: 0 }), false);
    assert.throws(() => sender.exportDelta({ generation: 0, revision: 0 }), /整份摘要/);

    // 足够新的基线仍可生成增量
    const recent = sender.publishedRevision();
    assert.equal(sender.canExportDelta(recent), true);
    const delta = sender.exportDelta(recent);
    assert.equal(delta.entries.length, 0);

    // 整份摘要照常可用于对齐
    const replica = new SummaryReplica(sender.exportSnapshot());
    assert.equal(replica.isAligned(sender.publishedState()), true);
  });
});
