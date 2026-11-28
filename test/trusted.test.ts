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

describe('可信入口：身份由应用铸造，载荷来源字段被忽略', () => {
  test('publish 只承认显式身份，payload 内伪造的 source 不影响去重身份', () => {
    const dir = tempDir('trusted');
    after(() => cleanup(dir));
    const bus = new RecordingBus();
    const topo = new SessionTopology('T', [
      {
        bridgeId: 'tu', peerCluster: 'U',
        mappings: [{
          incomingRid: topicRid('U', 'u.thing'),
          localTopicStableId: 't.thing',
          localDisplayName: 'thing',
        }],
        adjacency: {},
      },
    ]);
    const kernel = new BridgeKernel('T', topo, new JsonFileStore(`${dir}/s.json`), bus, []);

    const realId = eventIdentity('T', 't.thing', 1);
    // 载荷里塞入伪造的来源声明，内核不得读取。
    const forgedPayload = bytes(JSON.stringify({ sourceCluster: 'EVIL', sourceTopic: 'fake', offset: 999 }));

    const r1 = kernel.publish({
      identity: realId,
      payload: forgedPayload,
      localTopicStableId: 't.thing',
    });
    assert.equal(r1.kind, 'accepted');
    assert.equal(r1.identityKey, 'T#t.thing#0#1#1');

    // 用同样的真实身份、同样字节重放 => duplicate（而不是被载荷里的 EVIL 带偏）。
    const r2 = kernel.publish({
      identity: realId,
      payload: forgedPayload,
      localTopicStableId: 't.thing',
    });
    assert.equal(r2.kind, 'duplicate');
    assert.equal(bus.messages.length, 1);
    assert.deepEqual(bus.messages[0].identity, realId);

    // 载荷里的伪造字段原样保留在字节中，内核不解析、不清洗、也不信任。
    assert.deepEqual(JSON.parse(new TextDecoder().decode(bus.messages[0].payload)).sourceCluster, 'EVIL');
  });

  test('经桥到达的信封身份原样保留，桥无权重铸', () => {
    const dir = tempDir('bridge-id');
    after(() => cleanup(dir));
    const bus = new RecordingBus();
    const topo = new SessionTopology('L', [
      {
        bridgeId: 'lr', peerCluster: 'R',
        mappings: [{
          incomingRid: topicRid('R', 'r.thing'),
          localTopicStableId: 'l.thing',
          localDisplayName: '本地改名',
        }],
        adjacency: {},
      },
    ]);
    const kernel = new BridgeKernel('L', topo, new JsonFileStore(`${dir}/s.json`), bus, []);
    const originId = eventIdentity('R', 'r.thing', 3);

    kernel.receive('lr', topicRid('R', 'r.thing'), {
      identity: originId,
      payload: bytes('hello'),
      visitedPath: [topicRid('R', 'r.thing')],
    });

    assert.equal(bus.messages.length, 1);
    assert.deepEqual(bus.messages[0].identity, originId, '显示名改了，身份仍指向来源集群 R');
    assert.equal(bus.messages[0].displayName, '本地改名');
  });
});
