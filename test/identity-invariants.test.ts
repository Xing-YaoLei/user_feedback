import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  BridgeKernel,
  JsonFileStore,
  RecordingAdapter,
  RecordingBus,
  SessionTopology,
  stableForwardId,
  topicRid,
} from '../src/index.ts';
import { bytes, cleanup, eventIdentity, tempDir } from './helpers.ts';

function topo() {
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

describe('稳定转发 ID 与冲突持久化', () => {
  test('转发 ID 由原始身份与目标方向确定性派生，重启后不变', () => {
    const dir = tempDir('fwdid');
    after(() => cleanup(dir));
    const id = eventIdentity('L', 'l.thing', 11);
    const expected = stableForwardId(id, 'lr', topicRid('R', 'r.thing'));

    const k1 = new BridgeKernel(
      'L', topo(), new JsonFileStore(`${dir}/s.json`), new RecordingBus(),
      [new RecordingAdapter('lr')],
    );
    k1.publish({ identity: id, payload: bytes('m'), localTopicStableId: 'l.thing' });
    assert.equal(k1.forwardsFor(id)[0].forwardId, expected);

    const k2 = new BridgeKernel(
      'L', topo(), new JsonFileStore(`${dir}/s.json`), new RecordingBus(),
      [new RecordingAdapter('lr')],
    );
    assert.equal(k2.forwardsFor(id)[0].forwardId, expected);

    // 不同目标方向 => 不同转发 ID；同一身份不同 offset => 不同转发 ID。
    const otherOffset = eventIdentity('L', 'l.thing', 12);
    assert.notEqual(
      expected,
      stableForwardId(otherOffset, 'lr', topicRid('R', 'r.thing')),
    );
  });

  test('冲突标记随状态持久化，重启后仍在，且不会再入总线', () => {
    const dir = tempDir('conflict-persist');
    after(() => cleanup(dir));
    const statePath = `${dir}/s.json`;
    const id = eventIdentity('R', 'r.thing', 5);
    const env = (body: string) => ({
      identity: id,
      payload: bytes(body),
      visitedPath: [topicRid('R', 'r.thing')],
    });

    const bus1 = new RecordingBus();
    const k1 = new BridgeKernel('L', topo(), new JsonFileStore(statePath), bus1, []);
    k1.receive('lr', topicRid('R', 'r.thing'), env('first'));
    assert.equal(
      k1.receive('lr', topicRid('R', 'r.thing'), env('DIFFERENT')).kind,
      'conflict',
    );
    assert.equal(bus1.messages.length, 1);

    const bus2 = new RecordingBus();
    const k2 = new BridgeKernel('L', topo(), new JsonFileStore(statePath), bus2, []);
    const stored = k2.getDelivery(id, 'l.thing');
    assert.ok(stored);
    assert.equal(stored.conflict, true);
    assert.equal(stored.deliveredToBus, true);
    assert.equal(bus2.messages.length, 0, '重启不重放总线');

    // 崩溃恢复也不会把冲突记录重新投递给总线。
    assert.equal(k2.recoverPendingBusDeliveries(), 0);
    assert.equal(bus2.messages.length, 0);
  });
});
