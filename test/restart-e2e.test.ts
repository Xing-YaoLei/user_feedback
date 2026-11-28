import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { topicRid } from '../src/index.ts';
import {
  buildDiamond,
  bytes,
  cleanup,
  driveDiamond,
  eventIdentity,
} from './helpers.ts';

describe('整簇中断重启：只补发未确认方向，已投递不重复', () => {
  test('菱形走到一半整簇重启，恢复后轨迹与一气呵成完全等价', () => {
    const d1 = buildDiamond();
    after(() => d1.dirs.forEach(cleanup));

    const identity = eventIdentity('A', 'a.orders', 100);
    d1.A.publish({ identity, payload: bytes('e100'), localTopicStableId: 'a.orders' });

    // 只驱动第一跳 A -> B/C，随后整簇“掉电”。
    d1.A.driveForwarding();
    assert.equal(d1.buses.B.messages.length, 1);
    assert.equal(d1.buses.C.messages.length, 1);
    assert.equal(d1.buses.D.messages.length, 0);

    // 整簇重启：全新内核对象、全新总线、全新适配器，状态文件不变。
    const d2 = d1.restart();

    // 重启不重放本地总线（deliveredToBus 已持久化）。
    for (const c of ['A', 'B', 'C', 'D', 'E'] as const) {
      assert.equal(d2.buses[c].messages.length, 0, `${c} 重启后总线应为空`);
    }
    // B、C 上仍有未确认的去 D 待办。
    assert.equal(d2.B.forwardsFor(identity).some((f) => f.status === 'pending'), true);
    assert.equal(d2.C.forwardsFor(identity).some((f) => f.status === 'pending'), true);

    driveDiamond(d2);

    // 恢复后 D 仍只投递一次（两条路径汇合，复合键去重），E 收到，回边被拦。
    assert.equal(d2.buses.D.messages.length, 1);
    assert.equal(d2.buses.E.messages.length, 1);
    const dDelivery = d2.D.getDelivery(identity, 'd.orders');
    assert.ok(dDelivery);
    assert.deepEqual([...dDelivery.arrivedViaBridges].sort(), ['bd', 'cd']);

    const loops = d2.D.loopsFor(identity).map((l) => l.targetRid).sort();
    assert.deepEqual(loops, [topicRid('B', 'b.orders'), topicRid('C', 'c.orders')]);

    // 再重启一次并空跑：没有任何未确认方向，总线与适配器都零新增。
    const d3 = d2.restart();
    const report = d3.D.driveForwarding();
    assert.deepEqual(report.acked, []);
    assert.deepEqual(report.duplicate, []);
    for (const c of ['A', 'B', 'C', 'D', 'E'] as const) {
      assert.equal(d3.buses[c].messages.length, 0);
    }
    assert.equal(d3.links.every((l) => l.acceptedForwardIds.length === 0), true);
  });
});
