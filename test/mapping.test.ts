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
 * 构造 X -> Y 的单桥拓扑：X 上两个不同稳定主题 x.alpha / x.beta，
 * 在 Y 的固定映射表里都显示成同一个名字 "same-display-name"，
 * 但映射到两个不同的本地稳定 ID y.alpha / y.beta。
 */
function buildSameNameTopology() {
  const dirX = tempDir('mapX');
  const dirY = tempDir('mapY');
  const busX = new RecordingBus();
  const busY = new RecordingBus();

  const sessionsX: BridgeSession[] = [
    {
      bridgeId: 'xy', peerCluster: 'Y',
      mappings: [],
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
        { incomingRid: topicRid('X', 'x.alpha'), localTopicStableId: 'y.alpha', localDisplayName: 'same-display-name' },
        { incomingRid: topicRid('X', 'x.beta'), localTopicStableId: 'y.beta', localDisplayName: 'same-display-name' },
      ],
      adjacency: {},
    },
  ];

  const topoX = new SessionTopology('X', sessionsX);
  const topoY = new SessionTopology('Y', sessionsY);
  const X = new BridgeKernel('X', topoX, new JsonFileStore(`${dirX}/s.json`), busX, []);
  const Y = new BridgeKernel('Y', topoY, new JsonFileStore(`${dirY}/s.json`), busY, []);

  const alphaLink = new BridgeLinkAdapter(
    'xy', Y, 'xy', topicRid('Y', 'y.alpha'), topicRid('X', 'x.alpha'),
  );
  const betaLink = new BridgeLinkAdapter(
    'xy', Y, 'xy', topicRid('Y', 'y.beta'), topicRid('X', 'x.beta'),
  );
  const X2 = new BridgeKernel('X', topoX, new JsonFileStore(`${dirX}/s.json`), busX, [alphaLink, betaLink]);

  return { X: X2, Y, busX, busY, dirs: [dirX, dirY] };
}

describe('有限映射表：显示名与稳定身份解耦', () => {
  test('两个来源主题映射成同名本地主题，仍按稳定 ID 各自保留', () => {
    const t = buildSameNameTopology();
    after(() => t.dirs.forEach(cleanup));

    const idAlpha = eventIdentity('X', 'x.alpha', 1);
    const idBeta = eventIdentity('X', 'x.beta', 1);

    t.X.publish({ identity: idAlpha, payload: bytes('alpha-1'), localTopicStableId: 'x.alpha' });
    t.X.publish({ identity: idBeta, payload: bytes('beta-1'), localTopicStableId: 'x.beta' });
    t.X.driveForwarding();

    // Y 总线上两条投递，显示名相同，稳定 ID 不同。
    assert.equal(t.busY.messages.length, 2);
    assert.deepEqual(t.busY.messages.map((m) => m.displayName), ['same-display-name', 'same-display-name']);
    assert.deepEqual(t.busY.messages.map((m) => m.localTopicStableId).sort(), ['y.alpha', 'y.beta']);

    // 两个原始身份各自可独立查回，没有被误并为同一事件。
    assert.ok(t.Y.getDelivery(idAlpha, 'y.alpha'));
    assert.ok(t.Y.getDelivery(idBeta, 'y.beta'));
    assert.equal(t.Y.snapshot().deliveries.length, 2);
    assert.equal(t.Y.snapshot().loops.length, 0);
  });

  test('同一事件重复到达同一本地稳定主题只投递一次，即使显示名在会话间被改', () => {
    const dir = tempDir('rename');
    after(() => cleanup(dir));
    const bus = new RecordingBus();
    const id = eventIdentity('P', 'p.stable', 9);

    // 第一轮会话：显示名为 old-name。
    const topo1 = new SessionTopology('Q', [
      {
        bridgeId: 'pq', peerCluster: 'P',
        mappings: [{ incomingRid: topicRid('P', 'p.stable'), localTopicStableId: 'q.stable', localDisplayName: 'old-name' }],
        adjacency: {},
      },
    ]);
    const store = new JsonFileStore(`${dir}/s.json`);
    const kernel = new BridgeKernel('Q', topo1, store, bus, []);

    const env = {
      identity: id,
      payload: bytes('v1'),
      visitedPath: [topicRid('P', 'p.stable')],
    };
    const r1 = kernel.receive('pq', topicRid('P', 'p.stable'), env);
    assert.equal(r1.kind, 'accepted');

    // 第二轮会话：仅显示名改变（改名），稳定 ID 不变，沿用同一持久状态。
    const topo2 = new SessionTopology('Q', [
      {
        bridgeId: 'pq', peerCluster: 'P',
        mappings: [{ incomingRid: topicRid('P', 'p.stable'), localTopicStableId: 'q.stable', localDisplayName: 'brand-new-name' }],
        adjacency: {},
      },
    ]);
    const rebooted = new BridgeKernel('Q', topo2, new JsonFileStore(`${dir}/s.json`), bus, []);
    const r2 = rebooted.receive('pq', topicRid('P', 'p.stable'), env);

    assert.equal(r2.kind, 'duplicate');
    assert.equal(bus.messages.length, 1, '改名不产生新投递');
    // 历史接纳记录保留首次显示名；去重身份完全不受改名影响。
    const stored = rebooted.getDelivery(id, 'q.stable');
    assert.ok(stored);
    assert.equal(stored.localDisplayName, 'old-name');
    assert.equal(stored.identityKey, `${id.originCluster}#${id.topicStableId}#0#1#9`);
  });

  test('映射表未登记的入站资源被拒绝，不产生任何接纳', () => {
    const dir = tempDir('unmapped');
    after(() => cleanup(dir));
    const bus = new RecordingBus();
    const topo = new SessionTopology('Z', [
      {
        bridgeId: 'zx', peerCluster: 'X',
        mappings: [],
        adjacency: {},
      },
    ]);
    const kernel = new BridgeKernel('Z', topo, new JsonFileStore(`${dir}/s.json`), bus, []);
    const id = eventIdentity('X', 'x.ghost', 1);
    assert.throws(
      () => kernel.receive('zx', topicRid('X', 'x.ghost'), {
        identity: id,
        payload: bytes('ghost'),
        visitedPath: [topicRid('X', 'x.ghost')],
      }),
      /固定映射表/,
    );
    assert.equal(bus.messages.length, 0);
    assert.equal(kernel.snapshot().deliveries.length, 0);
  });
});
