import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ConfirmTracker,
  InMemoryTransportAdapter,
  UnknownPublishError,
  WaitCancelledError,
} from '../src/index.ts';

function createTracker(maxUnconfirmed = 10): ConfirmTracker {
  let seq = 0;
  return new ConfirmTracker({
    maxUnconfirmed,
    initialChannelId: 'ch-1',
    generateId: () => `pub-${++seq}`,
  });
}

describe('适配器两阶段发送', () => {
  it('prepare 后无序号且占用容量，accept 后取得序号', () => {
    const tracker = createTracker(2);
    const transport = new InMemoryTransportAdapter(tracker);

    const handle = transport.prepare({ messageId: 'm' });
    let record = tracker.getRecord(handle.publishId);
    assert.equal(record?.phase, 'prepared');
    assert.equal(record?.deliverySeq, null);
    assert.equal(tracker.unconfirmedCount, 1);

    transport.accept(handle);
    record = tracker.getRecord(handle.publishId);
    assert.equal(record?.phase, 'pending');
    assert.equal(record?.deliverySeq, 1);
  });

  it('prepare 阶段背压同样生效，accept 不改变容量', () => {
    const tracker = createTracker(1);
    const transport = new InMemoryTransportAdapter(tracker);

    const h = transport.prepare({ messageId: 'a' });
    assert.throws(() => transport.prepare({ messageId: 'b' }), /backpressure/i);
    transport.accept(h);
    assert.equal(tracker.unconfirmedCount, 1);
    assert.throws(() => transport.prepare({ messageId: 'b' }), /backpressure/i);
  });

  it('传输层在接纳前拒绝时，发布保持 prepared 并在通道关闭时不确定终结', async () => {
    const tracker = createTracker();
    const transport = new InMemoryTransportAdapter(tracker);

    assert.throws(
      () => transport.publish({ messageId: 'm' }, { rejectAtTransport: true }),
      /Transport refused/,
    );
    const records = tracker.getAllRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.phase, 'prepared');
    assert.equal(tracker.unconfirmedCount, 1);

    const wait = tracker.waitForSettlement(records[0]!.publishId);
    transport.emitChannelClosed({ channelId: 'ch-1' });
    const settlement = await wait;
    assert.equal(settlement.terminalStatus, 'channel-closed-indeterminate');
  });
});

describe('跟踪器释放', () => {
  it('dispose 拒绝未终结等待者，账目仍可查，事件幂等', async () => {
    const tracker = createTracker();
    const p = tracker.preparePublish({ messageId: 'm' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p.publishId });
    const wait = tracker.waitForSettlement(p.publishId);

    tracker.dispose();
    assert.equal(tracker.disposed, true);
    await assert.rejects(wait, /disposed/);
    // 账目保留。
    assert.equal(tracker.getRecord(p.publishId)?.phase, 'pending');
    // 重复 dispose 无副作用。
    assert.doesNotThrow(() => tracker.dispose());
  });

  it('未知 publishId 的等待拒绝 UnknownPublishError，预中止信号拒绝 WaitCancelledError', async () => {
    const tracker = createTracker();
    await assert.rejects(
      tracker.waitForSettlement('nope'),
      UnknownPublishError,
    );

    const p = tracker.preparePublish({ messageId: 'm' });
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      tracker.waitForSettlement(p.publishId, ac.signal),
      WaitCancelledError,
    );
  });
});
