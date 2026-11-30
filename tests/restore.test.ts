/**
 * 快照恢复(崩溃重建)场景测试:
 * - 从一份完整 SnapshotResult 恢复固定名单的全部节点:
 *   先用调用方回调恢复业务状态,再按每条通道原序补投在途消息;
 * - 快照携带每通道序号边界,恢复后后续发送从边界之后继续分配序号;
 * - 恢复切换到新的传输代次,旧连接上的迟到包(无论业务还是控制消息)一律丢弃;
 * - 已进入截面的消息与需要补投的消息,在重建后又从旧连接到达时各自只产生一次效果;
 * - 同一通道恢复后仍可继续接收新消息,并能再次发起并完成快照。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Harness, type InflightItem } from '../src/harness.ts';
import {
  SnapshotNode,
  type BusinessMessage,
  type NodeId,
  type Payload,
  type SnapshotResult,
} from '../src/snapshot.ts';
import { verifySnapshotResult, type AppState } from './verify.ts';

interface RestoredCluster {
  harness: Harness;
  nodes: Map<NodeId, SnapshotNode>;
  states: Map<NodeId, AppState>;
  completions: SnapshotResult[];
  restoreCalls: Array<{ id: NodeId; state: Payload }>;
}

/** 用完整快照在同一传输适配器上重建整个固定名单(切换代次后调用) */
function restoreCluster(
  harness: Harness,
  result: SnapshotResult,
): RestoredCluster {
  const nodes = new Map<NodeId, SnapshotNode>();
  const states = new Map<NodeId, AppState>();
  const completions: SnapshotResult[] = [];
  const restoreCalls: RestoredCluster['restoreCalls'] = [];
  for (const id of result.roster) {
    const state: AppState = { received: [] };
    states.set(id, state);
    const node = SnapshotNode.restore({
      id,
      result,
      transport: harness,
      captureState: () => structuredClone(state),
      onBusiness: ({ from, seq, payload }) => {
        state.received.push({ from, seq, payload });
      },
      restoreState: (nid, snapshotState) => {
        const snap = snapshotState as AppState;
        restoreCalls.push({ id: nid, state: structuredClone(snapshotState) });
        state.received = structuredClone(snap.received);
        // 截面中已吸收的业务消息:重建去重集合,挡住这些消息的旧连接迟到包
        return snap.received.map((r) => ({ from: r.from, seq: r.seq }));
      },
      onRoundComplete: (r) => completions.push(r),
      onEvent: harness.eventSink(id),
    });
    nodes.set(id, node);
    harness.register(node);
  }
  return { harness, nodes, states, completions, restoreCalls };
}

const businessItem = (harness: Harness, payload: string): InflightItem => {
  const it = harness.inflight.find(
    (x) => x.msg.kind === 'business' && (x.msg as BusinessMessage).payload === payload,
  );
  assert(it, `在途队列中找不到业务消息 ${payload}`);
  return it;
};

const staleCopy = (item: InflightItem): InflightItem =>
  structuredClone({ from: item.from, to: item.to, msg: item.msg });

const payloads = (state: AppState | undefined): unknown[] =>
  (state?.received ?? []).map((x) => x.payload);

test('恢复:截面消息与补投消息从旧连接重放各只生效一次,同通道可继续收新消息', () => {
  const harness = new Harness();
  const ids: NodeId[] = ['A', 'B'];
  const states = new Map<NodeId, AppState>();
  const nodes = new Map<NodeId, SnapshotNode>();
  const completions: SnapshotResult[] = [];
  for (const id of ids) {
    const state: AppState = { received: [] };
    states.set(id, state);
    const node = new SnapshotNode({
      id,
      roster: ids,
      transport: harness,
      captureState: () => structuredClone(state),
      onBusiness: ({ from, seq, payload }) => state.received.push({ from, seq, payload }),
      onRoundComplete: (r) => completions.push(r),
      onEvent: harness.eventSink(id),
    });
    nodes.set(id, node);
    harness.register(node);
  }
  const A = nodes.get('A')!;
  const B = nodes.get('B')!;

  // 1) 截面前流量:
  //   - absorbed-msg:B->A 且在 A 记录截面之前投递 → 进入 A 的节点截面
  //   - m1:A->B 暂不投递 → 截面前发出、截面后到达,成为需要补投的在途消息
  B.sendBusiness('A', 'absorbed-msg');
  A.sendBusiness('B', 'm1');

  // 留存已吸收消息的旧连接报文副本(稍后模拟它从旧连接迟到),再投递
  const staleAbsorbed = staleCopy(businessItem(harness, 'absorbed-msg'));
  assert.equal(harness.deliverOne((it) => it.msg.kind === 'business' && it.msg.payload === 'absorbed-msg'), true);
  assert.deepEqual(payloads(states.get('A')), ['absorbed-msg']);

  // 2) A 发起快照并记录截面;公告到达 B,B 记录截面(m1 仍滞留旧连接)
  assert.equal(A.startRound('r1'), true);
  assert.equal(harness.deliverOne((it) => it.msg.kind === 'announce' && it.to === 'B'), true);

  // m1 在 B 记录之后才到达 → 进入 A->B 通道记录
  assert.equal(harness.deliverOne((it) => it.msg.kind === 'business' && it.msg.payload === 'm1'), true);

  // 3) 截面后消息 m2:发于 A 记录之后,快照不计数;让它滞留到重建时刻
  A.sendBusiness('B', 'm2');

  // 只排空控制消息,保留 m2;快照成功完成(排空过程中产生的报告也一并投递)
  while (harness.deliverWhere((it) => it.msg.kind !== 'business') > 0) {
    /* 反复排空直到只剩滞留的业务消息 */
  }
  assert.equal(harness.inflight.length, 1, 'm2 应仍滞留在旧连接上');
  const r1 = completions.find((c) => c.roundId === 'r1');
  assert(r1, 'r1 应成功完成');
  verifySnapshotResult(harness, r1);

  // 快照带齐恢复所需信息:截面状态 + 在途消息 + 通道序号边界
  assert.deepEqual((r1.states.A as AppState).received.map((x) => x.payload), ['absorbed-msg']);
  assert.deepEqual((r1.states.B as AppState).received, []);
  assert.deepEqual(r1.channels['A->B'].messages.map((x) => x.payload), ['m1']);
  assert.equal(r1.channels['A->B'].nextSeq, 1); // A 截面前向 B 发了 1 条

  // 4) 崩溃重建:切换传输代次并清退旧连接队列(被清退报文可用于模拟迟到包),
  //    再按完整快照恢复整个名单
  const { generation: newGen, retired } = harness.bumpGeneration();
  assert.equal(newGen, 1);
  const staleM2 = retired.find(
    (it) => it.msg.kind === 'business' && (it.msg as BusinessMessage).payload === 'm2',
  );
  assert(staleM2, '旧连接队列中应能找到被清退的 m2');
  assert.equal(harness.inflight.length, 0);
  const restored = restoreCluster(harness, r1);
  const rA = restored.nodes.get('A')!;
  const rB = restored.nodes.get('B')!;
  assert.equal(rA.transportGeneration, 1);
  assert.equal(rB.transportGeneration, 1);

  // 恢复回调先于补投执行,且每个节点恰好一次、状态取自快照截面
  assert.deepEqual(restored.restoreCalls.map((c) => c.id).sort(), ['A', 'B']);
  assert.deepEqual(payloads(restored.states.get('A')), ['absorbed-msg']);
  assert.deepEqual(payloads(restored.states.get('B')), []);

  // 5) 按每条通道原序补投在途消息(m1)
  const replayed = harness.replayInTransit(r1);
  assert.equal(replayed, 1);
  assert.deepEqual(payloads(restored.states.get('B')), ['m1']);

  // 6) 两条消息又从旧连接到达:
  //   - 已进入 A 截面的 absorbed-msg
  //   - 截面后滞留的 m2(既不在截面也不在补投集合)
  harness.deliverStale(staleAbsorbed);
  harness.deliverStale(staleM2);

  // 旧连接上的控制消息(公告)迟到:同样被代次拦截,不会在恢复节点上重建轮次
  const staleAnnounce: InflightItem = {
    from: 'A',
    to: 'B',
    msg: { kind: 'announce', from: 'A', round: 'r-old', roster: ['A', 'B'], epoch: 0, gen: 0 },
  };
  harness.deliverStale(staleAnnounce);
  assert.deepEqual(rB.activeRoundIds(), []);

  const staleEvents = harness.trace.filter((e) => e.type === 'stale-generation');
  assert.equal(staleEvents.length, 3);
  assert(staleEvents.every((e) => e.gen === 0 && e.expectedGen === 1));

  // 最终业务状态:各自只产生一次效果,m2 从未生效
  assert.deepEqual(payloads(restored.states.get('A')), ['absorbed-msg']);
  assert.deepEqual(payloads(restored.states.get('B')), ['m1']);

  // 7) 补投消息在新代次内重复到达:(from, seq) 去重,不产生第二次效果
  harness.replayInTransit(r1);
  assert.deepEqual(payloads(restored.states.get('B')), ['m1']);
  assert(harness.trace.some((e) => e.type === 'duplicate-business' && e.node === 'B'));

  // 8) 同一通道恢复后继续接收新消息,序号从边界之后续接(m1 占用 seq=0 → 新消息 seq=1)
  rA.sendBusiness('B', 'm3');
  const m3 = harness.inflight.at(-1)!;
  assert.equal(m3.msg.kind, 'business');
  assert.equal((m3.msg as BusinessMessage).seq, 1);
  assert.equal(m3.msg.gen, 1); // 新代次戳
  harness.deliverOne((it) => it.msg.kind === 'business' && (it.msg as BusinessMessage).payload === 'm3');
  assert.deepEqual(payloads(restored.states.get('B')), ['m1', 'm3']);

  // 反向通道同样可用
  rB.sendBusiness('A', 'm4');
  harness.flush();
  assert.deepEqual(payloads(restored.states.get('A')), ['absorbed-msg', 'm4']);

  // 9) 恢复后的集群仍可发起并完成新一轮快照,结果经得起轨迹复验
  assert.equal(rA.startRound('r2'), true);
  harness.flush({ seed: 11, dupProb: 0.2 });
  const r2 = restored.completions.find((c) => c.roundId === 'r2');
  assert(r2, '恢复后新一轮快照应成功完成');
  verifySnapshotResult(harness, r2);
});

test('恢复:三节点全名单恢复,多通道原序补投、序号边界逐通道续接', () => {
  const harness = new Harness();
  const ids: NodeId[] = ['A', 'B', 'C'];
  const states = new Map<NodeId, AppState>();
  const nodes = new Map<NodeId, SnapshotNode>();
  const completions: SnapshotResult[] = [];
  for (const id of ids) {
    const state: AppState = { received: [] };
    states.set(id, state);
    const node = new SnapshotNode({
      id,
      roster: ids,
      transport: harness,
      captureState: () => structuredClone(state),
      onBusiness: ({ from, seq, payload }) => state.received.push({ from, seq, payload }),
      onRoundComplete: (r) => completions.push(r),
      onEvent: harness.eventSink(id),
    });
    nodes.set(id, node);
    harness.register(node);
  }
  const A = nodes.get('A')!;
  const B = nodes.get('B')!;
  const C = nodes.get('C')!;

  // 截面前流量布局:
  //  A->B a-b-0 滞留(在途) | A->C a-c-0 提前投递(C 截面吸收)
  //  B->C b-c-0 滞留(在途) | C->A c-a-0 提前投递(A 截面吸收)
  A.sendBusiness('B', 'a-b-0'); // A seq 0
  A.sendBusiness('C', 'a-c-0'); // A seq 1
  B.sendBusiness('C', 'b-c-0'); // B seq 0
  C.sendBusiness('A', 'c-a-0'); // C seq 0

  harness.deliverOne((it) => it.msg.kind === 'business' && (it.msg as BusinessMessage).payload === 'a-c-0');
  harness.deliverOne((it) => it.msg.kind === 'business' && (it.msg as BusinessMessage).payload === 'c-a-0');

  assert.equal(A.startRound('r1'), true);
  harness.deliverWhere((it) => it.msg.kind === 'announce'); // B、C 记录截面,两条滞留消息仍在旧连接

  // 滞留消息在接收方记录之后到达 → 进入各自通道记录
  harness.deliverOne((it) => it.msg.kind === 'business' && (it.msg as BusinessMessage).payload === 'a-b-0');
  harness.deliverOne((it) => it.msg.kind === 'business' && (it.msg as BusinessMessage).payload === 'b-c-0');

  // 截面后消息 a-b-late:A 的下一个序号 seq=2,滞留到重建时刻
  A.sendBusiness('B', 'a-b-late');

  while (harness.deliverWhere((it) => it.msg.kind !== 'business') > 0) {
    /* 反复排空直到只剩滞留的业务消息 */
  }
  const r1 = completions.find((c) => c.roundId === 'r1');
  assert(r1, 'r1 应成功完成');
  verifySnapshotResult(harness, r1);

  // 通道记录与序号边界
  assert.deepEqual(r1.channels['A->B'].messages.map((x) => x.payload), ['a-b-0']);
  assert.equal(r1.channels['A->B'].nextSeq, 1);
  assert.deepEqual(r1.channels['B->C'].messages.map((x) => x.payload), ['b-c-0']);
  assert.equal(r1.channels['B->C'].nextSeq, 1);
  assert.deepEqual(r1.channels['A->C'].messages, []);
  assert.equal(r1.channels['A->C'].nextSeq, 1); // a-c-0 已吸收,但发送计数边界仍为 1
  assert.equal(r1.channels['B->A'].nextSeq, 0); // B 截面前未向 A 发送

  // 重建:切换代次并清退旧连接队列(截面后迟到消息随队列被清退)
  const { retired } = harness.bumpGeneration();
  const staleLate = retired.find(
    (it) => it.msg.kind === 'business' && (it.msg as BusinessMessage).payload === 'a-b-late',
  );
  assert(staleLate, '旧连接队列中应能找到被清退的 a-b-late');
  const restored = restoreCluster(harness, r1);
  assert.equal(harness.replayInTransit(r1), 2);

  assert.deepEqual(payloads(restored.states.get('A')), ['c-a-0']);
  assert.deepEqual(payloads(restored.states.get('B')), ['a-b-0']);
  assert.deepEqual(payloads(restored.states.get('C')), ['a-c-0', 'b-c-0']);

  // 旧连接迟到包(截面后消息)被新代次丢弃
  harness.deliverStale(staleLate);
  assert.deepEqual(payloads(restored.states.get('B')), ['a-b-0']);
  assert(harness.trace.some((e) => e.type === 'stale-generation' && e.node === 'B'));

  // 序号边界逐通道续接:
  //  A 出边界之和 = A->B(1) + A->C(1) = 2 → 新消息 seq=2
  //  B 出边界之和 = B->A(0) + B->C(1) = 1 → 新消息 seq=1
  const rA = restored.nodes.get('A')!;
  const rB = restored.nodes.get('B')!;
  rA.sendBusiness('B', 'a-b-new');
  rB.sendBusiness('A', 'b-a-new');
  const tail = harness.inflight.slice(-2);
  assert.equal((tail[0].msg as BusinessMessage).seq, 2);
  assert.equal((tail[1].msg as BusinessMessage).seq, 1);
  assert(tail.every((it) => it.msg.gen === 1));
  harness.flush();

  assert.deepEqual(payloads(restored.states.get('B')), ['a-b-0', 'a-b-new']);
  assert.deepEqual(payloads(restored.states.get('A')), ['c-a-0', 'b-a-new']);

  // 恢复后新快照成功
  assert.equal(rA.startRound('r2'), true);
  harness.flush({ seed: 23, dupProb: 0.25 });
  const r2 = restored.completions.find((c) => c.roundId === 'r2');
  assert(r2, '恢复后新一轮快照应成功完成');
  verifySnapshotResult(harness, r2);
});

test('恢复:快照缺截面或节点不在名单时明确报错', () => {
  const harness = new Harness();
  const result: SnapshotResult = {
    roundId: 'r1',
    epoch: 0,
    roster: ['A', 'B'],
    states: { A: { received: [] } }, // 缺 B
    channels: {
      'A->B': { from: 'A', to: 'B', messages: [], nextSeq: 0 },
      'B->A': { from: 'B', to: 'A', messages: [], nextSeq: 0 },
    },
  };
  const noop = () => {};
  assert.throws(
    () =>
      SnapshotNode.restore({
        id: 'X',
        result,
        transport: harness,
        captureState: () => null,
        onBusiness: noop,
        restoreState: noop,
      }),
    /不在快照名单/,
  );
  assert.throws(
    () =>
      SnapshotNode.restore({
        id: 'B',
        result,
        transport: harness,
        captureState: () => null,
        onBusiness: noop,
        restoreState: noop,
      }),
    /缺少节点 B 的本地截面/,
  );
});
