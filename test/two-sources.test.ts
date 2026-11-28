import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  BridgeKernel,
  BridgeLinkAdapter,
  JsonFileStore,
  RecordingBus,
  SessionTopology,
  topicRid,
  type BridgeSession,
} from '../src/index.ts';
import { bytes, cleanup, eventIdentity, tempDir } from './helpers.ts';

/**
 * 两个不同来源主题（X/x.alpha、X/x.beta）经同一座桥到 Y，
 * Y 的固定映射表把二者都显示成 "unified-orders"，但落到不同稳定 ID。
 * 再共同转发到 Z，Z 上同样撞显示名、不同稳定 ID，验证全链路各自保留。
 */
describe('两个来源主题落到相同显示名：端到端各自保留', () => {
  test('不同原始身份 + 相同显示名，不被误并为同一事件', () => {
    const dirs = [tempDir('twoX'), tempDir('twoY'), tempDir('twoZ')];
    after(() => dirs.forEach(cleanup));
    const [dX, dY, dZ] = dirs;
    const busX = new RecordingBus();
    const busY = new RecordingBus();
    const busZ = new RecordingBus();

    const sessionsX: BridgeSession[] = [
      {
        bridgeId: 'xy', peerCluster: 'Y', mappings: [],
        adjacency: {
          'x.alpha': [topicRid('Y', 'y.alpha')],
          'x.beta': [topicRid('Y', 'y.beta')],
        },
      },
    ];
    const sessionsY: BridgeSession[] = [
      {
        bridgeId: 'xy', peerCluster: 'X',
        mappings: [
          { incomingRid: topicRid('X', 'x.alpha'), localTopicStableId: 'y.alpha', localDisplayName: 'unified-orders' },
          { incomingRid: topicRid('X', 'x.beta'), localTopicStableId: 'y.beta', localDisplayName: 'unified-orders' },
        ],
        adjacency: {},
      },
      {
        bridgeId: 'yz', peerCluster: 'Z',
        mappings: [
          { incomingRid: topicRid('Z', 'z.alpha'), localTopicStableId: 'y.alpha', localDisplayName: 'unified-orders' },
          { incomingRid: topicRid('Z', 'z.beta'), localTopicStableId: 'y.beta', localDisplayName: 'unified-orders' },
        ],
        adjacency: {
          'y.alpha': [topicRid('Z', 'z.alpha')],
          'y.beta': [topicRid('Z', 'z.beta')],
        },
      },
    ];
    const sessionsZ: BridgeSession[] = [
      {
        bridgeId: 'yz', peerCluster: 'Y',
        mappings: [
          { incomingRid: topicRid('Y', 'y.alpha'), localTopicStableId: 'z.alpha', localDisplayName: 'unified-orders' },
          { incomingRid: topicRid('Y', 'y.beta'), localTopicStableId: 'z.beta', localDisplayName: 'unified-orders' },
        ],
        adjacency: {},
      },
    ];

    const topoX = new SessionTopology('X', sessionsX);
    const topoY = new SessionTopology('Y', sessionsY);
    const topoZ = new SessionTopology('Z', sessionsZ);
    const X = new BridgeKernel('X', topoX, new JsonFileStore(`${dX}/s.json`), busX, []);
    const Y = new BridgeKernel('Y', topoY, new JsonFileStore(`${dY}/s.json`), busY, []);
    const Z = new BridgeKernel('Z', topoZ, new JsonFileStore(`${dZ}/s.json`), busZ, []);

    // X -> Y 两个方向（同桥不同目标，适配器各自独立）。
    X.registerAdapter(new BridgeLinkAdapter('xy', Y, 'xy', topicRid('Y', 'y.alpha'), topicRid('X', 'x.alpha')));
    X.registerAdapter(new BridgeLinkAdapter('xy', Y, 'xy', topicRid('Y', 'y.beta'), topicRid('X', 'x.beta')));
    // Y -> Z 两个方向。
    Y.registerAdapter(new BridgeLinkAdapter('yz', Z, 'yz', topicRid('Z', 'z.alpha'), topicRid('Y', 'y.alpha')));
    Y.registerAdapter(new BridgeLinkAdapter('yz', Z, 'yz', topicRid('Z', 'z.beta'), topicRid('Y', 'y.beta')));

    const idAlpha = eventIdentity('X', 'x.alpha', 1);
    const idBeta = eventIdentity('X', 'x.beta', 1);
    X.publish({ identity: idAlpha, payload: bytes('alpha-body'), localTopicStableId: 'x.alpha' });
    X.publish({ identity: idBeta, payload: bytes('beta-body'), localTopicStableId: 'x.beta' });

    X.driveForwarding();
    Y.driveForwarding();

    // Y：两条投递，显示名相同，稳定 ID 不同，原始身份不同。
    assert.equal(busY.messages.length, 2);
    assert.deepEqual(busY.messages.map((m) => m.displayName), ['unified-orders', 'unified-orders']);
    assert.deepEqual(busY.messages.map((m) => m.localTopicStableId).sort(), ['y.alpha', 'y.beta']);
    assert.deepEqual(busY.messages.map((m) => m.identity.originCluster), ['X', 'X']);
    assert.deepEqual(busY.messages.map((m) => m.identity.topicStableId).sort(), ['x.alpha', 'x.beta']);

    // Z：同样两条，撞显示名但各自独立，没有任何一方被去重吞掉。
    assert.equal(busZ.messages.length, 2);
    assert.deepEqual(busZ.messages.map((m) => m.localTopicStableId).sort(), ['z.alpha', 'z.beta']);
    assert.ok(Z.getDelivery(idAlpha, 'z.alpha'));
    assert.ok(Z.getDelivery(idBeta, 'z.beta'));
    assert.equal(Z.snapshot().deliveries.length, 2);

    // 反向校验：同一事件重放仍按复合键折叠，证明“各自保留”靠的是身份区分，
    // 而不是无脑不去重。
    const dup = Y.getDelivery(idAlpha, 'y.alpha');
    assert.ok(dup);
    assert.equal(dup.deliveredToBus, true);
    assert.equal(busY.messages.length, 2);
  });
});
