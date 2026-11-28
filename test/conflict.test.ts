import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  BridgeKernel,
  JsonFileStore,
  RecordingBus,
  SessionTopology,
  topicRid,
} from '../src/index.ts';
import { bytes, cleanup, eventIdentity, tempDir } from './helpers.ts';

function singleKernel(prefix: string) {
  const dir = tempDir(prefix);
  const bus = new RecordingBus();
  const topo = new SessionTopology('L', [
    {
      bridgeId: 'lr', peerCluster: 'R',
      mappings: [{
        incomingRid: topicRid('R', 'r.thing'),
        localTopicStableId: 'l.thing',
        localDisplayName: 'thing',
      }],
      adjacency: {},
    },
  ]);
  const kernel = new BridgeKernel('L', topo, new JsonFileStore(`${dir}/s.json`), bus, []);
  return { dir, bus, kernel };
}

describe('冲突：身份相同但载荷不同', () => {
  test('第二份载荷返回 conflict，首份载荷保留且不二次投递', () => {
    const { dir, bus, kernel } = singleKernel('conflict');
    after(() => cleanup(dir));

    const id = eventIdentity('R', 'r.thing', 5);
    const envelopeFor = (payload: Uint8Array) => ({
      identity: id,
      payload,
      visitedPath: [topicRid('R', 'r.thing')],
    });

    const r1 = kernel.receive('lr', topicRid('R', 'r.thing'), envelopeFor(bytes('payload-v1')));
    assert.equal(r1.kind, 'accepted');
    const r2 = kernel.receive('lr', topicRid('R', 'r.thing'), envelopeFor(bytes('payload-v2-DIFFERENT')));
    assert.equal(r2.kind, 'conflict');

    assert.equal(bus.messages.length, 1);
    assert.deepEqual(bus.messages[0].payload, bytes('payload-v1'));

    const stored = kernel.getDelivery(id, 'l.thing');
    assert.ok(stored);
    assert.equal(stored.conflict, true);
    // 同载荷重放仍是 duplicate，冲突状态不会被冲掉。
    const r3 = kernel.receive('lr', topicRid('R', 'r.thing'), envelopeFor(bytes('payload-v1')));
    assert.equal(r3.kind, 'duplicate');
    assert.equal(bus.messages.length, 1);
  });

  test('不同 offset 是不同身份，互不冲突', () => {
    const { dir, bus, kernel } = singleKernel('distinct');
    after(() => cleanup(dir));

    const id5 = eventIdentity('R', 'r.thing', 5);
    const id6 = eventIdentity('R', 'r.thing', 6);
    const env = (offset: number, body: string) => ({
      identity: eventIdentity('R', 'r.thing', offset),
      payload: bytes(body),
      visitedPath: [topicRid('R', 'r.thing')],
    });

    assert.equal(kernel.receive('lr', topicRid('R', 'r.thing'), env(5, 'a')).kind, 'accepted');
    assert.equal(kernel.receive('lr', topicRid('R', 'r.thing'), env(6, 'b')).kind, 'accepted');
    assert.equal(bus.messages.length, 2);
    assert.ok(kernel.getDelivery(id5, 'l.thing'));
    assert.ok(kernel.getDelivery(id6, 'l.thing'));
  });
});
