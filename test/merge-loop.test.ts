import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  BridgeKernel,
  BridgeLinkAdapter,
  JsonFileStore,
  RecordingAdapter,
  RecordingBus,
  SessionTopology,
  topicRid,
} from '../src/index.ts';
import { bytes, cleanup, eventIdentity, tempDir } from './helpers.ts';

/**
 * 场景：本地 L 经两条桥收到同一事件。
 * - 第一条路径到达时，邻接目标 R/r.thing 尚未访问 => 产生 pending 待办；
 * - 第二条路径带来的访问并集已包含 R/r.thing => 该方向应转为回环，
 *   pending 待办必须被撤销，驱动转发时不得再发出。
 */
describe('多路径合并：新出现的回环撤销挂起待办', () => {
  test('pending 方向在路径并集覆盖目标后转为 loop，且不被驱动', () => {
    const dir = tempDir('merge-loop');
    after(() => cleanup(dir));
    const bus = new RecordingBus();
    const topo = new SessionTopology('L', [
      {
        bridgeId: 'b1', peerCluster: 'P',
        mappings: [{
          incomingRid: topicRid('P', 'p.thing'),
          localTopicStableId: 'l.thing',
          localDisplayName: 'thing',
        }],
        adjacency: { 'l.thing': [topicRid('R', 'r.thing')] },
      },
      {
        bridgeId: 'b2', peerCluster: 'Q',
        mappings: [{
          incomingRid: topicRid('Q', 'q.thing'),
          localTopicStableId: 'l.thing',
          localDisplayName: 'thing',
        }],
        adjacency: {},
      },
    ]);
    const adapter = new RecordingAdapter('b1');
    const kernel = new BridgeKernel(
      'L', topo, new JsonFileStore(`${dir}/s.json`), bus, [adapter],
    );
    const id = eventIdentity('P', 'p.thing', 1);

    // 第一条路径：R 尚未访问 => 产生去 R 的 pending 待办。
    const r1 = kernel.receive('b1', topicRid('P', 'p.thing'), {
      identity: id,
      payload: bytes('v'),
      visitedPath: [topicRid('P', 'p.thing')],
    });
    assert.equal(r1.kind, 'accepted');
    const pending = kernel.forwardsFor(id);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].targetRid, topicRid('R', 'r.thing'));
    assert.equal(pending[0].status, 'pending');

    // 第二条路径（另一座桥）：信封只含此前已访问资源，其中已经过 R。
    // 本地资源 L/l.thing 不在信封里（由内核在接纳时并入），因此不是入向回环，
    // 而是同事件 duplicate；并入后访问并集覆盖 R => 去 R 方向被识别为回环。
    const r2 = kernel.receive('b2', topicRid('Q', 'q.thing'), {
      identity: id,
      payload: bytes('v'),
      visitedPath: [
        topicRid('P', 'p.thing'),
        topicRid('R', 'r.thing'),
        topicRid('Q', 'q.thing'),
      ],
    });
    assert.equal(r2.kind, 'duplicate');

    // 待办已撤销，回环已记录，驱动不会再向适配器发出。
    assert.deepEqual(kernel.forwardsFor(id), []);
    const loops = kernel.loopsFor(id);
    assert.equal(loops.length, 1);
    assert.equal(loops[0].bridgeId, 'b1');
    assert.equal(loops[0].targetRid, topicRid('R', 'r.thing'));

    const report = kernel.driveForwarding();
    assert.deepEqual(report.acked, []);
    assert.deepEqual(report.failed, []);
    assert.equal(adapter.acceptedForwardIds.length, 0);

    // 本地总线仍然只有一次投递（复合键去重）。
    assert.equal(bus.messages.length, 1);
  });
});
