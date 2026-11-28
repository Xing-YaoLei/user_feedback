import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  BridgeKernel,
  FailOnSaveStore,
  FlakyAdapter,
  JsonFileStore,
  RecordingAdapter,
  RecordingBus,
  SessionTopology,
  topicRid,
} from '../src/index.ts';
import { bytes, cleanup, eventIdentity, tempDir } from './helpers.ts';

function forwardTopology() {
  return new SessionTopology('L', [
    {
      bridgeId: 'lr', peerCluster: 'R',
      mappings: [{
        incomingRid: topicRid('R', 'r.thing'),
        localTopicStableId: 'l.thing',
        localDisplayName: 'thing',
      }],
      adjacency: { 'l.thing': [topicRid('R', 'r.thing')] },
    },
  ]);
}

describe('持久化与幂等补发', () => {
  test('接纳与转发待办先原子落盘再确认；重启后只补发未确认方向', () => {
    const dir = tempDir('restart');
    after(() => cleanup(dir));
    const statePath = `${dir}/state.json`;
    const bus1 = new RecordingBus();
    const adapter1 = new RecordingAdapter('lr');

    const k1 = new BridgeKernel(
      'L', forwardTopology(), new JsonFileStore(statePath), bus1, [adapter1],
    );
    const id = eventIdentity('L', 'l.thing', 1);
    k1.publish({ identity: id, payload: bytes('x'), localTopicStableId: 'l.thing' });

    // 尚未驱动转发：待办已随接纳一起落盘。
    const pending = k1.forwardsFor(id);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].status, 'pending');

    // 模拟进程重启：新内核、新总线、新适配器，从同一状态文件恢复。
    const bus2 = new RecordingBus();
    const adapter2 = new RecordingAdapter('lr');
    const k2 = new BridgeKernel(
      'L', forwardTopology(), new JsonFileStore(statePath), bus2, [adapter2],
    );

    // 重启不会自动重复入总线（记录里 deliveredToBus 已持久化）。
    assert.equal(bus2.messages.length, 0);
    const recovered = k2.forwardsFor(id);
    assert.equal(recovered[0].status, 'pending');

    const report = k2.driveForwarding();
    assert.equal(report.acked.length, 1);
    assert.equal(adapter2.acceptedForwardIds.length, 1);
    // 稳定转发 ID 在重启前后完全一致。
    assert.equal(adapter2.acceptedForwardIds[0], pending[0].forwardId);

    // 再次重启：没有未确认方向，不会重复补发。
    const bus3 = new RecordingBus();
    const adapter3 = new RecordingAdapter('lr');
    const k3 = new BridgeKernel(
      'L', forwardTopology(), new JsonFileStore(statePath), bus3, [adapter3],
    );
    const report3 = k3.driveForwarding();
    assert.deepEqual(report3.acked, []);
    assert.deepEqual(report3.duplicate, []);
    assert.equal(adapter3.acceptedForwardIds.length, 0);
    assert.equal(k3.forwardsFor(id)[0].status, 'acked');
  });

  test('确认丢失：对端已接纳但本地落盘失败，补发只命中幂等去重', () => {
    const dir = tempDir('ackloss');
    after(() => cleanup(dir));
    const statePath = `${dir}/state.json`;
    const bus = new RecordingBus();
    const adapter = new RecordingAdapter('lr');
    const id = eventIdentity('L', 'l.thing', 2);

    // publish 会落盘两次：①接纳+待办原子提交 ②总线投递标记。
    // 令第 3 次 save（转发确认）失败，前两次必须成功，输入确认语义不受影响。
    const store = new FailOnSaveStore(new JsonFileStore(statePath), 3);
    const k1 = new BridgeKernel('L', forwardTopology(), store, bus, [adapter]);
    k1.publish({ identity: id, payload: bytes('y'), localTopicStableId: 'l.thing' });

    const report1 = k1.driveForwarding();
    // 适配器实际接纳了，但确认落盘失败 => 方向仍是 pending，报告为 failed。
    assert.equal(adapter.acceptedForwardIds.length, 1);
    assert.equal(report1.failed.length, 1);
    assert.equal(report1.acked.length, 0);
    assert.equal(k1.forwardsFor(id)[0].status, 'pending');

    // 重启后补发：对端按同一稳定转发 ID 去重，返回 duplicate 而非二次接纳。
    const adapter2 = new RecordingAdapter('lr');
    // 模拟对端记忆：把第一次的 forwardId 预先放进新适配器的已见集合，
    // 通过一次真实 accept 复刻“对端已接纳”状态。
    const fwdId = k1.forwardsFor(id)[0].forwardId;
    adapter2.accept(fwdId, {
      identity: id,
      payload: bytes('y'),
      visitedPath: [topicRid('L', 'l.thing')],
    });
    assert.equal(adapter2.acceptedForwardIds.length, 1);

    const k2 = new BridgeKernel(
      'L', forwardTopology(), new JsonFileStore(statePath), new RecordingBus(), [adapter2],
    );
    const report2 = k2.driveForwarding();
    assert.deepEqual(report2.duplicate, [fwdId]);
    assert.deepEqual(report2.acked, []);
    // 对端总共只接纳过一次。
    assert.equal(adapter2.acceptedForwardIds.length, 1);
    assert.equal(k2.forwardsFor(id)[0].status, 'acked');
  });

  test('对端暂时故障：失败方向保持待办，恢复后补发成功', () => {
    const dir = tempDir('flaky');
    after(() => cleanup(dir));
    const bus = new RecordingBus();
    const flaky = new FlakyAdapter('lr', 2);
    const k = new BridgeKernel(
      'L', forwardTopology(), new JsonFileStore(`${dir}/s.json`), bus, [flaky],
    );
    const id = eventIdentity('L', 'l.thing', 3);
    k.publish({ identity: id, payload: bytes('z'), localTopicStableId: 'l.thing' });

    const r1 = k.driveForwarding();
    assert.equal(r1.failed.length, 1);
    assert.equal(flaky.acceptedForwardIds.length, 0);
    assert.equal(k.forwardsFor(id)[0].status, 'pending');

    const r2 = k.driveForwarding();
    assert.equal(r2.failed.length, 1);
    const r3 = k.driveForwarding();
    assert.equal(r3.acked.length, 1);
    assert.equal(flaky.acceptedForwardIds.length, 1);
    assert.equal(k.forwardsFor(id)[0].status, 'acked');
  });

  test('总线投递崩溃恢复：未标记 delivered 的记录重投，总线幂等不重复', () => {
    const dir = tempDir('buscrash');
    after(() => cleanup(dir));
    const statePath = `${dir}/s.json`;
    const id = eventIdentity('L', 'l.thing', 4);

    const k1 = new BridgeKernel(
      'L', forwardTopology(), new JsonFileStore(statePath), new RecordingBus(), [],
    );
    k1.publish({ identity: id, payload: bytes('w'), localTopicStableId: 'l.thing' });

    // 手工构造“落盘后、投递标记前崩溃”的状态：重置 deliveredToBus。
    const crashedStore = new JsonFileStore(statePath);
    const state = crashedStore.load();
    assert.equal(state.deliveries.length, 1);
    state.deliveries[0].deliveredToBus = false;
    crashedStore.save(state);

    const recoveryBus = new RecordingBus();
    const k2 = new BridgeKernel(
      'L', forwardTopology(), new JsonFileStore(statePath), recoveryBus, [],
    );
    const recovered = k2.recoverPendingBusDeliveries();
    assert.equal(recovered, 1);
    assert.equal(recoveryBus.messages.length, 1);

    // 再恢复一次：总线与内核双重幂等，不会出现第二条。
    assert.equal(k2.recoverPendingBusDeliveries(), 0);
    assert.equal(recoveryBus.messages.length, 1);
  });

  test('回环记录持久化：重启后仍可查，且不会因重启复活成转发待办', () => {
    const dir = tempDir('looppersist');
    after(() => cleanup(dir));
    const statePath = `${dir}/s.json`;
    const id = eventIdentity('R', 'r.thing', 8);
    const topo = new SessionTopology('L', [
      {
        bridgeId: 'lr', peerCluster: 'R',
        mappings: [{
          incomingRid: topicRid('R', 'r.thing'),
          localTopicStableId: 'l.thing',
          localDisplayName: 'thing',
        }],
        adjacency: { 'l.thing': [topicRid('R', 'r.thing')] },
      },
    ]);

    const k1 = new BridgeKernel('L', topo, new JsonFileStore(statePath), new RecordingBus(), []);
    // 路径只含此前已访问资源；L/l.thing 已出现过，再次到达即入向回环。
    const outcome = k1.receive('lr', topicRid('R', 'r.thing'), {
      identity: id,
      payload: bytes('loop'),
      visitedPath: [
        topicRid('R', 'r.thing'),
        topicRid('L', 'l.thing'),
        topicRid('R', 'r.thing'),
      ],
    });
    assert.equal(outcome.kind, 'loop');

    const k2 = new BridgeKernel('L', topo, new JsonFileStore(statePath), new RecordingBus(), []);
    const loops = k2.loopsFor(id);
    assert.equal(loops.length, 1);
    assert.equal(loops[0].targetRid, topicRid('L', 'l.thing'));
    // 回环记录携带检测时的完整路径（含再次到达的本地资源）。
    assert.deepEqual(loops[0].atPath, [
      topicRid('R', 'r.thing'),
      topicRid('L', 'l.thing'),
      topicRid('R', 'r.thing'),
      topicRid('L', 'l.thing'),
    ]);
    // 回环方向没有转发待办，重启后依然没有。
    assert.deepEqual(k2.forwardsFor(id), []);
    assert.equal(k2.snapshot().deliveries.length, 0, '纯回环不产生本地接纳记录');
  });
});
