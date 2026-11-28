import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { topicRid } from '../src/index.ts';
import {
  buildDiamond,
  bytes,
  cleanup,
  decode,
  driveDiamond,
  eventIdentity,
} from './helpers.ts';

describe('菱形路径 + 回边：本地投递去重与转发轨迹', () => {
  const diamond = buildDiamond();
  after(() => diamond.dirs.forEach(cleanup));

  test('同一事件经两条桥到达只入总线一次，身份全程不变，回边被拦截', () => {
    const identity = eventIdentity('A', 'a.orders', 42);
    const payload = bytes('order-created#42');

    // 可信入口在 A 铸造身份（载荷里即便有 source 字段也不会被读取）。
    const published = diamond.A.publish({
      identity,
      payload,
      localTopicStableId: 'a.orders',
      displayName: 'orders',
    });
    assert.equal(published.kind, 'accepted');

    // 逐跳驱动整条菱形。
    driveDiamond(diamond);

    // ---- 每个集群对该复合键恰好一次本地投递 ----
    assert.equal(diamond.buses.A.messages.length, 1);
    assert.equal(diamond.buses.B.messages.length, 1);
    assert.equal(diamond.buses.C.messages.length, 1);
    assert.equal(diamond.buses.D.messages.length, 1);
    assert.equal(diamond.buses.E.messages.length, 1);

    // ---- 原始身份在整条路径上不变 ----
    for (const bus of [diamond.buses.B, diamond.buses.C, diamond.buses.D, diamond.buses.E]) {
      assert.deepEqual(bus.messages[0].identity, identity);
      assert.equal(decode(bus.messages[0].payload), 'order-created#42');
    }

    // ---- D 是两条路径的汇合点：复合键相同 => 第二次到达是 duplicate ----
    const dDelivery = diamond.D.getDelivery(identity, 'd.orders');
    assert.ok(dDelivery);
    assert.equal(dDelivery.deliveredToBus, true);
    assert.deepEqual([...dDelivery.arrivedViaBridges].sort(), ['bd', 'cd']);

    // 路径并集覆盖全部已访问资源，且按首次访问有序去重。
    assert.deepEqual(dDelivery.visitedUnion, [
      topicRid('A', 'a.orders'),
      topicRid('B', 'b.orders'),
      topicRid('D', 'd.orders'),
      topicRid('C', 'c.orders'),
    ]);

    // ---- 回边：D -> B/b.orders 与 D -> C/c.orders 均已在路径中 => 回环 ----
    const loops = diamond.D.loopsFor(identity);
    const loopTargets = loops.map((l) => l.targetRid).sort();
    assert.deepEqual(loopTargets, [topicRid('B', 'b.orders'), topicRid('C', 'c.orders')]);
    for (const l of loops) {
      assert.ok(l.atPath.includes(l.targetRid), '回环记录必须携带检测时的路径');
    }

    // 回环方向不产生转发待办；只有去 E 的新方向被转发。
    const dForwards = diamond.D.forwardsFor(identity);
    assert.equal(dForwards.length, 1);
    assert.equal(dForwards[0].targetRid, topicRid('E', 'e.orders'));
    assert.equal(dForwards[0].status, 'acked');

    // E 收到时路径末端正确，身份仍是 A 铸造的那份。
    assert.deepEqual(diamond.buses.E.messages[0].visitedPath.at(-1), topicRid('E', 'e.orders'));

    // ---- 显示名被各桥改成同名，但稳定 ID 不同 ----
    assert.equal(diamond.buses.B.messages[0].displayName, 'unified-orders');
    assert.equal(diamond.buses.D.messages[0].displayName, 'unified-orders');
    assert.equal(diamond.buses.B.messages[0].localTopicStableId, 'b.orders');
    assert.equal(diamond.buses.D.messages[0].localTopicStableId, 'd.orders');
  });

  test('重复驱动不产生重复投递、重复接纳（稳定转发 ID 幂等）', () => {
    const identity = eventIdentity('A', 'a.orders', 42);

    const busCounts = () => ({
      A: diamond.buses.A.messages.length,
      B: diamond.buses.B.messages.length,
      C: diamond.buses.C.messages.length,
      D: diamond.buses.D.messages.length,
      E: diamond.buses.E.messages.length,
    });
    const before = busCounts();
    const report = diamond.D.driveForwarding();
    const after = busCounts();

    assert.deepEqual(after, before);
    assert.deepEqual(report.acked, []);
    assert.deepEqual(report.duplicate, []);
    assert.ok(report.alreadyAcked >= 1);

    // 链路上每个适配器对同一 forwardId 只实际接纳一次。
    const accepted = diamond.links.map((l) => l.acceptedForwardIds.length);
    assert.ok(accepted.every((n) => n <= 1), '每个方向最多实际接纳一次');
    assert.ok(accepted.some((n) => n === 1));

    // 身份在转发轨迹中仍可查回原始记录。
    assert.ok(diamond.A.getDelivery(identity, 'a.orders'));
  });
});
