import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BackpressureError,
  ConfirmTracker,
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

describe('序号分配与独立标识', () => {
  it('传输接纳前没有通道序号，接纳后取得从 1 递增的序号', () => {
    const tracker = createTracker();
    const p1 = tracker.preparePublish({ messageId: 'm-1' });
    const p2 = tracker.preparePublish({ messageId: 'm-2' });

    assert.equal(tracker.getRecord(p1.publishId)?.deliverySeq, null);
    assert.equal(tracker.getRecord(p1.publishId)?.phase, 'prepared');

    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p1.publishId });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p2.publishId });

    assert.equal(tracker.getRecord(p1.publishId)?.deliverySeq, 1);
    assert.equal(tracker.getRecord(p2.publishId)?.deliverySeq, 2);
    assert.equal(tracker.getRecord(p1.publishId)?.phase, 'pending');
    assert.equal(tracker.unconfirmedCount, 2);
  });

  it('业务 messageId 相同的两次发送拥有独立 publishId，可独立查询', () => {
    const tracker = createTracker();
    const a = tracker.preparePublish({ messageId: 'dup' });
    const b = tracker.preparePublish({ messageId: 'dup' });
    assert.notEqual(a.publishId, b.publishId);

    tracker.notifyAccepted({ channelId: 'ch-1', publishId: a.publishId });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: b.publishId });
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });

    const records = tracker.getRecordsByMessageId('dup');
    assert.equal(records.length, 2);
    assert.equal(records[0]?.terminalStatus, 'acknowledged');
    assert.equal(records[1]?.terminalStatus, null);
    assert.notEqual(records[0]?.publishId, records[1]?.publishId);
  });

  it('显式 deliverySeq 必须严格递增，违规事件进入诊断且不改账目', () => {
    const tracker = createTracker();
    const p1 = tracker.preparePublish({ messageId: 'm' });
    tracker.notifyAccepted({
      channelId: 'ch-1',
      publishId: p1.publishId,
      deliverySeq: 5,
    });
    const p2 = tracker.preparePublish({ messageId: 'm' });
    tracker.notifyAccepted({
      channelId: 'ch-1',
      publishId: p2.publishId,
      deliverySeq: 3,
    });

    assert.equal(tracker.getRecord(p2.publishId)?.phase, 'prepared');
    const diag = tracker.getChannelDiagnostics('ch-1');
    assert.equal(diag?.ignoredEvents.length, 1);
    assert.equal(diag?.ignoredEvents[0]?.kind, 'ignored-accepted');
  });
});

describe('退回与确认分别记录', () => {
  it('退回先于 ack 到达，后续 ack 不抹掉退回事实', () => {
    const tracker = createTracker();
    const p = tracker.preparePublish({ messageId: 'm-1', routingKey: 'rk' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p.publishId });

    const returns: unknown[] = [];
    const terminals: unknown[] = [];
    tracker.onReturn((record, reason) => returns.push({ record, reason }));
    tracker.onTerminal(() => terminals.push(1));

    tracker.notifyReturn({
      channelId: 'ch-1',
      publishId: p.publishId,
      code: 312,
      text: 'NO_ROUTE',
    });

    let record = tracker.getRecord(p.publishId);
    assert.equal(record?.returned?.code, 312);
    assert.equal(record?.terminalStatus, null);
    assert.equal(record?.phase, 'pending');

    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });
    record = tracker.getRecord(p.publishId);
    assert.equal(record?.terminalStatus, 'acknowledged');
    assert.equal(record?.returned?.code, 312);
    assert.equal(record?.returned?.text, 'NO_ROUTE');
    assert.equal(returns.length, 1);
    assert.equal(terminals.length, 1);
  });

  it('nack 与退回共存，终结状态为 nacked 且退回事实保留', () => {
    const tracker = createTracker();
    const p = tracker.preparePublish({ messageId: 'm' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p.publishId });
    tracker.notifyReturn({ channelId: 'ch-1', publishId: p.publishId, code: 404, text: 'x' });
    tracker.notifyNack({ channelId: 'ch-1', deliverySeq: 1, multiple: false });

    const record = tracker.getRecord(p.publishId);
    assert.equal(record?.terminalStatus, 'nacked');
    assert.equal(record?.returned?.code, 404);
  });

  it('重复退回只保留第一次事实，重复事件进诊断', () => {
    const tracker = createTracker();
    const p = tracker.preparePublish({ messageId: 'm' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p.publishId });
    tracker.notifyReturn({ channelId: 'ch-1', publishId: p.publishId, code: 312, text: 'first' });
    tracker.notifyReturn({ channelId: 'ch-1', publishId: p.publishId, code: 500, text: 'second' });

    assert.equal(tracker.getRecord(p.publishId)?.returned?.text, 'first');
    assert.equal(tracker.getChannelDiagnostics('ch-1')?.lateEvents.length, 1);
    assert.equal(
      tracker.getChannelDiagnostics('ch-1')?.lateEvents[0]?.kind,
      'duplicate-return',
    );
  });
});

describe('multiple 确认语义', () => {
  it('multiple 覆盖该序号以内全部未决发布，范围外保留', () => {
    const tracker = createTracker();
    const ids = [1, 2, 3, 4].map(() => {
      const prepared = tracker.preparePublish({ messageId: 'm' });
      tracker.notifyAccepted({ channelId: 'ch-1', publishId: prepared.publishId });
      return prepared.publishId;
    });

    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 2, multiple: true });

    assert.equal(tracker.getRecord(ids[0]!)?.terminalStatus, 'acknowledged');
    assert.equal(tracker.getRecord(ids[1]!)?.terminalStatus, 'acknowledged');
    assert.equal(tracker.getRecord(ids[0]!)?.settledByMultiple, true);
    assert.equal(tracker.getRecord(ids[2]!)?.terminalStatus, null);
    assert.equal(tracker.getRecord(ids[3]!)?.terminalStatus, null);
    assert.equal(tracker.unconfirmedCount, 2);
  });

  it('multiple=true 且序号 0 终结本通道全部未决，包括未接纳的 prepared', () => {
    const tracker = createTracker();
    const accepted = tracker.preparePublish({ messageId: 'a' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: accepted.publishId });
    const onlyPrepared = tracker.preparePublish({ messageId: 'b' });

    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 0, multiple: true });

    assert.equal(tracker.getRecord(accepted.publishId)?.terminalStatus, 'acknowledged');
    assert.equal(tracker.getRecord(onlyPrepared.publishId)?.terminalStatus, 'acknowledged');
    assert.equal(tracker.getRecord(onlyPrepared.publishId)?.deliverySeq, null);
    assert.equal(tracker.unconfirmedCount, 0);
  });

  it('乱序单条确认按序号精确终结', () => {
    const tracker = createTracker();
    const ids = [1, 2, 3].map(() => {
      const prepared = tracker.preparePublish({ messageId: 'm' });
      tracker.notifyAccepted({ channelId: 'ch-1', publishId: prepared.publishId });
      return prepared.publishId;
    });

    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 3, multiple: false });
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });

    assert.equal(tracker.getRecord(ids[2]!)?.terminalStatus, 'acknowledged');
    assert.equal(tracker.getRecord(ids[0]!)?.terminalStatus, 'acknowledged');
    assert.equal(tracker.getRecord(ids[1]!)?.terminalStatus, null);
    assert.equal(tracker.getRecord(ids[0]!)?.settledByMultiple, false);
  });

  it('重叠范围与重复确认只使每条发布终结一次，终结通知只发一次', () => {
    const tracker = createTracker();
    let notifications = 0;
    tracker.onTerminal(() => notifications++);

    const ids = [1, 2, 3, 4].map(() => {
      const prepared = tracker.preparePublish({ messageId: 'm' });
      tracker.notifyAccepted({ channelId: 'ch-1', publishId: prepared.publishId });
      return prepared.publishId;
    });

    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 3, multiple: true });
    // 重叠范围：1-3 已终结，只有 4 是新终结。
    tracker.notifyNack({ channelId: 'ch-1', deliverySeq: 4, multiple: true });
    // 重复单条确认：目标已不存在，进诊断，不产生通知。
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 2, multiple: false });

    assert.equal(notifications, 4);
    assert.equal(tracker.unconfirmedCount, 0);
    assert.equal(tracker.getRecord(ids[0]!)?.terminalStatus, 'acknowledged');
    assert.equal(tracker.getRecord(ids[3]!)?.terminalStatus, 'nacked');
    const diag = tracker.getChannelDiagnostics('ch-1');
    assert.ok(diag?.ignoredEvents.some((e) => e.kind === 'ignored-ack'));
  });
});

describe('背压与等待取消', () => {
  it('容量满时在接纳新发布前抛背压，终结释放名额后可继续', () => {
    const tracker = createTracker(2);
    const p1 = tracker.preparePublish({ messageId: 'a' });
    const p2 = tracker.preparePublish({ messageId: 'b' });
    assert.equal(tracker.unconfirmedCount, 2);

    assert.throws(
      () => tracker.preparePublish({ messageId: 'c' }),
      (err: unknown) => err instanceof BackpressureError && err.limit === 2,
    );

    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p1.publishId });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p2.publishId });
    // 接纳本身不释放容量。
    assert.throws(() => tracker.preparePublish({ messageId: 'c' }), BackpressureError);

    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });
    assert.equal(tracker.unconfirmedCount, 1);
    const p3 = tracker.preparePublish({ messageId: 'c' });
    assert.ok(p3.publishId);
    assert.equal(tracker.unconfirmedCount, 2);
  });

  it('等待者取消后账目保留且继续占用容量，后续确认仍正常终结一次', async () => {
    const tracker = createTracker(1);
    const p = tracker.preparePublish({ messageId: 'm' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p.publishId });

    const ac = new AbortController();
    const wait = tracker.waitForSettlement(p.publishId, ac.signal);
    ac.abort();
    await assert.rejects(wait, WaitCancelledError);

    // 取消等待不影响账目与容量。
    assert.equal(tracker.unconfirmedCount, 1);
    assert.equal(tracker.getRecord(p.publishId)?.phase, 'pending');
    assert.throws(() => tracker.preparePublish({ messageId: 'other' }), BackpressureError);

    let notifications = 0;
    tracker.onTerminal(() => notifications++);
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });

    assert.equal(tracker.getRecord(p.publishId)?.terminalStatus, 'acknowledged');
    assert.equal(notifications, 1);
    assert.equal(tracker.unconfirmedCount, 0);
  });

  it('已终结发布的等待立即结算，结算中携带退回事实', async () => {
    const tracker = createTracker();
    const p = tracker.preparePublish({ messageId: 'm' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p.publishId });
    tracker.notifyReturn({ channelId: 'ch-1', publishId: p.publishId, code: 312, text: 'nr' });
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });

    const settlement = await tracker.waitForSettlement(p.publishId);
    assert.equal(settlement.terminalStatus, 'acknowledged');
    assert.equal(settlement.returned?.code, 312);
  });

  it('未终结发布的等待在 ack 时 resolve', async () => {
    const tracker = createTracker();
    const p = tracker.preparePublish({ messageId: 'm' });
    tracker.notifyAccepted({ channelId: 'ch-1', publishId: p.publishId });

    const wait = tracker.waitForSettlement(p.publishId);
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });
    const settlement = await wait;
    assert.equal(settlement.publishId, p.publishId);
    assert.equal(settlement.terminalStatus, 'acknowledged');
  });
});
