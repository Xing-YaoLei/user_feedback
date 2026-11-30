import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BackpressureError,
  ChannelNotOpenError,
  ConfirmTracker,
  InMemoryTransportAdapter,
} from '../src/index.ts';
import type { PublishRecord, Settlement } from '../src/index.ts';

function createTracker(maxUnconfirmed = 10): ConfirmTracker {
  let seq = 0;
  return new ConfirmTracker({
    maxUnconfirmed,
    initialChannelId: 'ch-1',
    generateId: () => `pub-${++seq}`,
  });
}

describe('通道关闭、代次与迟到事件', () => {
  it('通道关闭使未确认发布进入不确定状态，容量释放但账目保留', () => {
    const tracker = createTracker();
    const p1 = tracker.preparePublish({ messageId: 'a' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p1.publishId });
    const p2 = tracker.preparePublish({ messageId: 'b' }); // 仅 prepared

    tracker.closeChannel({ channelId: 'ch-1', replyCode: 320, replyText: 'CONNECTION_FORCED' });

    for (const id of [p1.publishId, p2.publishId]) {
      const record = tracker.getRecord(id);
      assert.equal(record?.terminalStatus, 'channel-closed-indeterminate');
      assert.equal(record?.settledByMultiple, null);
      assert.equal(record?.phase, 'terminal');
    }
    assert.equal(tracker.unconfirmedCount, 0);
    // 账目仍可查询。
    assert.equal(tracker.getAllRecords().length, 2);
    assert.equal(tracker.getChannelDiagnostics('ch-1')?.open, false);
  });

  it('等待者在通道关闭时收到不确定结算，退回事实仍可查', async () => {
    const tracker = createTracker();
    const p = tracker.preparePublish({ messageId: 'm' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p.publishId });
    tracker.notifyReturn({ channelId: 'ch-1', publishId: p.publishId, code: 312, text: 'nr' });

    const wait = tracker.waitForSettlement(p.publishId);
    tracker.closeChannel({ channelId: 'ch-1' });

    const settlement = await wait;
    assert.equal(settlement.terminalStatus, 'channel-closed-indeterminate');
    assert.equal(settlement.returned?.code, 312);
    assert.equal(tracker.getRecord(p.publishId)?.returned?.code, 312);
  });

  it('新通道使用新代次并从 1 重新编号', () => {
    const tracker = createTracker();
    const old = tracker.preparePublish({ messageId: 'old' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: old.publishId });
    assert.equal(tracker.getRecord(old.publishId)?.deliverySeq, 1);

    tracker.closeChannel({ channelId: 'ch-1' });
    tracker.openChannel('ch-2');

    assert.equal(tracker.currentChannelId, 'ch-2');
    assert.equal(tracker.currentGeneration, 2);

    const fresh = tracker.preparePublish({ messageId: 'new' });
    tracker.notifyAccepted({ channelId: 'ch-2', publishId: fresh.publishId });
    const record = tracker.getRecord(fresh.publishId);
    assert.equal(record?.deliverySeq, 1);
    assert.equal(record?.generation, 2);
    assert.equal(tracker.getChannelDiagnostics('ch-2')?.lastDeliverySeq, 1);
  });

  it('旧通道的迟到 ack/nack/return/accepted 只进原通道诊断，不改动任何账目', () => {
    const tracker = createTracker();
    const p = tracker.preparePublish({ messageId: 'm' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p.publishId });
    tracker.closeChannel({ channelId: 'ch-1' });
    tracker.openChannel('ch-2');

    const before = tracker.getRecord(p.publishId);
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });
    tracker.notifyNack({ channelId: 'ch-1', deliverySeq: 1, multiple: false });
    tracker.notifyReturn({ channelId: 'ch-1', publishId: p.publishId, code: 312, text: 'late' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p.publishId });
    tracker.closeChannel({ channelId: 'ch-1' });

    const after = tracker.getRecord(p.publishId);
    assert.deepEqual(after, before);
    assert.equal(after?.terminalStatus, 'channel-closed-indeterminate');
    assert.equal(after?.returned, null);

    const diag = tracker.getChannelDiagnostics('ch-1');
    const kinds = diag?.lateEvents.map((e) => e.kind) ?? [];
    assert.deepEqual(kinds, [
      'late-ack',
      'late-nack',
      'late-return',
      'late-accepted',
      'late-close',
    ]);
    // 新通道不受影响。
    assert.equal(tracker.getChannelDiagnostics('ch-2')?.lateEvents.length, 0);
  });

  it('未知通道事件进入孤儿诊断，不影响现有账目', () => {
    const tracker = createTracker();
    tracker.notifyAck({ channelId: 'ghost', deliverySeq: 1, multiple: false });
    tracker.notifyReturn({ channelId: 'ghost', publishId: 'x', code: 1, text: 'x' });

    const diag = tracker.getChannelDiagnostics('orphan:ghost');
    assert.equal(diag?.ignoredEvents.length, 2);
    assert.equal(tracker.getAllRecords().length, 0);
  });

  it('开放通道上无法关联的确认进入忽略诊断', () => {
    const tracker = createTracker();
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 99, multiple: false });
    const diag = tracker.getChannelDiagnostics('ch-1');
    assert.equal(diag?.ignoredEvents[0]?.kind, 'ignored-ack');
  });

  it('无开放通道时 prepare 被拒绝', () => {
    const tracker = createTracker();
    tracker.closeChannel({ channelId: 'ch-1' });
    assert.throws(
      () => tracker.preparePublish({ messageId: 'm' }),
      ChannelNotOpenError,
    );
  });

  it('openChannel 自动关闭仍开放的旧通道，旧发布转为不确定', () => {
    const tracker = createTracker();
    const p = tracker.preparePublish({ messageId: 'm' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p.publishId });

    tracker.openChannel('ch-2');

    assert.equal(
      tracker.getRecord(p.publishId)?.terminalStatus,
      'channel-closed-indeterminate',
    );
    assert.equal(tracker.currentGeneration, 2);
  });
});

describe('跨代次 messageId 查询', () => {
  it('同一业务 messageId 在两个通道代次的发送独立终结、独立可查', () => {
    const tracker = createTracker();
    const first = tracker.preparePublish({ messageId: 'order-42' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: first.publishId });
    tracker.notifyReturn({
      channelId: 'ch-1',
      publishId: first.publishId,
      code: 312,
      text: 'NO_ROUTE',
    });
    tracker.closeChannel({ channelId: 'ch-1' });
    tracker.openChannel('ch-2');

    const second = tracker.preparePublish({ messageId: 'order-42' });
    tracker.notifyAccepted({ channelId: 'ch-2', publishId: second.publishId });
    tracker.notifyAck({ channelId: 'ch-2', deliverySeq: 1, multiple: false });

    const records = tracker.getRecordsByMessageId('order-42');
    assert.equal(records.length, 2);
    const [r1, r2] = records;
    assert.equal(r1?.generation, 1);
    assert.equal(r1?.terminalStatus, 'channel-closed-indeterminate');
    assert.equal(r1?.returned?.code, 312);
    assert.equal(r2?.generation, 2);
    assert.equal(r2?.terminalStatus, 'acknowledged');
    assert.equal(r2?.returned, null);
    // 按各自 publishId 独立查询。
    assert.notEqual(tracker.getRecord(first.publishId), null);
    assert.notEqual(tracker.getRecord(second.publishId), null);
  });
});

describe('适配器端到端崩溃与交错场景', () => {
  it('场景：发送三条 → 退回第二条 → 范围 ack(2,multiple) → 通道崩溃 → 新通道重发', async () => {
    const tracker = createTracker(8);
    const transport = new InMemoryTransportAdapter(tracker);

    const h1 = transport.publish({ messageId: 'evt', routingKey: 'a' });
    const h2 = transport.publish({ messageId: 'evt', routingKey: 'b' });
    const h3 = transport.publish({ messageId: 'evt', routingKey: 'c' });
    assert.deepEqual(
      [h1.publishId, h2.publishId, h3.publishId].every((id, i, arr) => arr.indexOf(id) === i),
      true,
    );

    // 第二条先被退回。
    transport.emitReturn({ channelId: 'ch-1', publishId: h2.publishId, code: 312, text: 'NO_ROUTE' });
    // 范围确认覆盖序号 1、2。
    transport.emitAck('ch-1', 2, true);

    const s1: Settlement = await h1.settled;
    const s2: Settlement = await h2.settled;
    assert.equal(s1.terminalStatus, 'acknowledged');
    assert.equal(s1.settledByMultiple, true);
    assert.equal(s2.terminalStatus, 'acknowledged');
    assert.equal(s2.returned?.code, 312); // ack 没抹掉退回。

    // 第三条尚未确认时通道崩溃。
    let s3: Settlement;
    const crashWait = h3.settled.then((s) => {
      s3 = s;
    });
    transport.emitChannelClosed({ channelId: 'ch-1', replyCode: 320, replyText: 'forced' });
    await crashWait;
    assert.equal(s3!.terminalStatus, 'channel-closed-indeterminate');

    // 新通道代次重新编号，重发同 messageId。
    tracker.openChannel('ch-2');
    const h4 = transport.publish({ messageId: 'evt', routingKey: 'c-retry' });
    assert.equal(tracker.getRecord(h4.publishId)?.deliverySeq, 1);
    assert.equal(h4.generation, 2);
    transport.emitAck('ch-2', 1, false);
    const s4 = await h4.settled;
    assert.equal(s4.terminalStatus, 'acknowledged');
    assert.equal(s4.settledByMultiple, false);

    const all = tracker.getRecordsByMessageId('evt');
    assert.equal(all.length, 4);
    const statuses = all.map((r: PublishRecord) => r.terminalStatus);
    assert.deepEqual(statuses, [
      'acknowledged',
      'acknowledged',
      'channel-closed-indeterminate',
      'acknowledged',
    ]);
  });

  it('场景：容量上限下取消等待不释放名额，通道关闭统一释放', async () => {
    const tracker = createTracker(2);
    const transport = new InMemoryTransportAdapter(tracker);

    const h1 = transport.publish({ messageId: 'a' });
    const h2 = transport.publish({ messageId: 'b' });
    assert.throws(() => transport.publish({ messageId: 'c' }), BackpressureError);

    const ac = new AbortController();
    const cancelled = tracker.waitForSettlement(h1.publishId, ac.signal);
    ac.abort();
    await assert.rejects(cancelled, /cancelled/);

    // 名额仍被占用。
    assert.equal(tracker.unconfirmedCount, 2);
    assert.throws(() => transport.publish({ messageId: 'c' }), BackpressureError);

    transport.emitChannelClosed({ channelId: 'ch-1' });
    assert.equal(tracker.unconfirmedCount, 0);
    const s2 = await h2.settled;
    assert.equal(s2.terminalStatus, 'channel-closed-indeterminate');
  });

  it('场景：乱序确认与 multiple=0 交错，每条发布恰好终结一次', () => {
    const tracker = createTracker();
    let terminalCount = 0;
    tracker.onTerminal((record) => {
      terminalCount++;
      assert.equal(record.phase, 'terminal');
    });

    const handles = [1, 2, 3, 4, 5].map(() => {
      const prepared = tracker.preparePublish({ messageId: 'm' });
      tracker.notifyAccepted({ channelId: 'ch-1', publishId: prepared.publishId });
      return prepared.publishId;
    });

    // 乱序单条：先确认 4。
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 4, multiple: false });
    // multiple=0：终结通道全部剩余未决（1,2,3,5）。
    tracker.notifyNack({ channelId: 'ch-1', deliverySeq: 0, multiple: true });
    // 迟到/重复事件不再终结。
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 4, multiple: false });
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 0, multiple: true });

    assert.equal(terminalCount, 5);
    assert.equal(tracker.unconfirmedCount, 0);
    const statuses = handles.map((id) => tracker.getRecord(id)?.terminalStatus);
    assert.deepEqual(statuses, [
      'nacked',
      'nacked',
      'nacked',
      'acknowledged',
      'nacked',
    ]);
  });

  it('场景：退回后通道崩溃，诊断同时保留退回事实与不确定状态', () => {
    const tracker = createTracker();
    const transport = new InMemoryTransportAdapter(tracker);
    const h = transport.publish({ messageId: 'm' });

    transport.emitReturn({ channelId: 'ch-1', publishId: h.publishId, code: 313, text: 'NO_CONSUMERS' });
    transport.emitChannelClosed({ channelId: 'ch-1' });

    const record = tracker.getRecord(h.publishId);
    assert.equal(record?.returned?.code, 313);
    assert.equal(record?.terminalStatus, 'channel-closed-indeterminate');
    assert.equal(record?.phase, 'terminal');
  });
});
