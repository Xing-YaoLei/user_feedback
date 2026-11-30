import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ChannelNotOpenError,
  ConfirmTracker,
  InMemoryTransportAdapter,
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

/** 在指定通道上发布并接纳，返回 publishId。 */
function publish(tracker: ConfirmTracker, channelId: string, messageId: string): string {
  const prepared = tracker.preparePublish({ messageId, channelId });
  tracker.notifyAccepted({ channelId, publishId: prepared.publishId });
  return prepared.publishId;
}

describe('跨通道批量等待', () => {
  it('登记时固定各通道当前代次未终结发布，全部终结后按通道逐条返回', async () => {
    const tracker = createTracker();
    tracker.openChannel('ch-2', { keepCurrentOpen: true });

    const a1 = publish(tracker, 'ch-1', 'a1');
    const a2 = publish(tracker, 'ch-1', 'a2');
    const b1 = publish(tracker, 'ch-2', 'b1');

    let resolved = false;
    const wait = tracker.waitForChannelSettlements(['ch-1', 'ch-2']).then((batches) => {
      resolved = true;
      return batches;
    });

    // 第二条先被退回；a1 与 b1 确认后 a2 仍未终结，批次不完成。
    tracker.notifyReturn({ channelId: 'ch-1', publishId: a2, code: 312, text: 'NO_ROUTE' });
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });
    tracker.notifyAck({ channelId: 'ch-2', deliverySeq: 1, multiple: false });
    await Promise.resolve();
    assert.equal(resolved, false);

    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 2, multiple: false });
    const batches = await wait;
    assert.equal(resolved, true);

    assert.equal(batches.length, 2);
    const [batch1, batch2] = batches;
    assert.equal(batch1?.channelId, 'ch-1');
    assert.equal(batch1?.generation, 1);
    assert.deepEqual(
      batch1?.settlements.map((s) => s.publishId),
      [a1, a2],
    );
    assert.equal(batch1?.settlements[0]?.terminalStatus, 'acknowledged');
    assert.equal(batch1?.settlements[1]?.terminalStatus, 'acknowledged');
    // 退回事实随结算一起返回，不被 ack 抹掉。
    assert.equal(batch1?.settlements[1]?.returned?.code, 312);
    assert.equal(batch2?.channelId, 'ch-2');
    assert.equal(batch2?.generation, 2);
    assert.deepEqual(
      batch2?.settlements.map((s) => s.publishId),
      [b1],
    );
  });

  it('等待开始后继续发布不进入结束条件', async () => {
    const tracker = createTracker();
    const m1 = publish(tracker, 'ch-1', 'm1');

    const wait = tracker.waitForChannelSettlements(['ch-1']);

    // 登记后继续发布：不属于本批次，不阻塞结束条件。
    const m2 = publish(tracker, 'ch-1', 'm2');

    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });
    const batches = await wait;
    assert.equal(batches[0]?.settlements.length, 1);
    assert.equal(batches[0]?.settlements[0]?.publishId, m1);

    // m2 仍未终结，之后由自己的确认独立终结。
    assert.equal(tracker.getRecord(m2)?.terminalStatus, null);
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 2, multiple: false });
    assert.equal(tracker.getRecord(m2)?.terminalStatus, 'acknowledged');
  });

  it('通道关闭后以同一标识重开并复用序号，旧批次与另一通道一起正确结算', async () => {
    const tracker = createTracker();
    tracker.openChannel('ch-2', { keepCurrentOpen: true });

    const a1 = publish(tracker, 'ch-1', 'a1'); // ch-1 gen1 seq1
    const a2 = publish(tracker, 'ch-1', 'a2'); // ch-1 gen1 seq2
    const b1 = publish(tracker, 'ch-2', 'b1'); // ch-2 gen2 seq1

    const wait = tracker.waitForChannelSettlements(['ch-1', 'ch-2']);

    // ch-1 关闭：旧批次两条发布以不确定终结。
    tracker.closeChannel({ channelId: 'ch-1', replyCode: 320, replyText: 'forced' });
    // 关闭后、重开前到达的迟到 ack 只进旧代次诊断。
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });

    // 同一标识重开：新代次，序号复用（重新从 1 开始）；ch-2 保持开放。
    tracker.openChannel('ch-1', { keepCurrentOpen: true });
    assert.equal(tracker.currentChannelId, 'ch-1');
    assert.equal(tracker.currentGeneration, 3);
    const c1 = publish(tracker, 'ch-1', 'c1');
    assert.equal(tracker.getRecord(c1)?.deliverySeq, 1);
    assert.equal(tracker.getRecord(c1)?.generation, 3);

    // 重开后的发布由自己的代次处理：ack 序号 1 终结 c1，与旧批次无关。
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });
    assert.equal(tracker.getRecord(c1)?.terminalStatus, 'acknowledged');

    // 另一通道的发布终结后，整个批次完成。
    tracker.notifyAck({ channelId: 'ch-2', deliverySeq: 1, multiple: false });
    const batches = await wait;

    const [batch1, batch2] = batches;
    assert.equal(batch1?.channelId, 'ch-1');
    assert.equal(batch1?.generation, 1);
    assert.deepEqual(
      batch1?.settlements.map((s) => s.publishId),
      [a1, a2],
    );
    assert.deepEqual(
      batch1?.settlements.map((s) => s.terminalStatus),
      ['channel-closed-indeterminate', 'channel-closed-indeterminate'],
    );
    assert.equal(batch2?.channelId, 'ch-2');
    assert.equal(batch2?.generation, 2);
    assert.equal(batch2?.settlements[0]?.publishId, b1);
    assert.equal(batch2?.settlements[0]?.terminalStatus, 'acknowledged');

    // 旧代次账目与诊断保留：迟到 ack 在 gen1 的 lateEvents；当前代次是 gen3。
    assert.equal(tracker.getRecord(a1)?.generation, 1);
    assert.equal(tracker.getRecord(a1)?.terminalStatus, 'channel-closed-indeterminate');
    const gen1 = tracker.getChannelDiagnostics('ch-1', 1);
    assert.equal(gen1?.open, false);
    assert.deepEqual(
      gen1?.lateEvents.map((e) => e.kind),
      ['late-ack'],
    );
    const current = tracker.getChannelDiagnostics('ch-1');
    assert.equal(current?.generation, 3);
    assert.equal(current?.open, true);
    // 全部代次（含历史代次）按创建顺序可查。
    assert.deepEqual(
      tracker.getAllChannelDiagnostics().map((d) => `${d.channelId}#${d.generation}`),
      ['ch-1#1', 'ch-2#2', 'ch-1#3'],
    );
  });

  it('批次只含登记时尚未终结的发布（含未接纳的 prepared）', async () => {
    const tracker = createTracker();
    const done = publish(tracker, 'ch-1', 'done');
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });

    const preparedOnly = tracker.preparePublish({ messageId: 'prepared-only' }).publishId;
    const pending = publish(tracker, 'ch-1', 'pending');

    const wait = tracker.waitForChannelSettlements(['ch-1']);
    tracker.closeChannel({ channelId: 'ch-1' });

    const batches = await wait;
    assert.deepEqual(
      batches[0]?.settlements.map((s) => s.publishId),
      [preparedOnly, pending],
    );
    assert.ok(
      batches[0]!.settlements.every((s) => s.terminalStatus === 'channel-closed-indeterminate'),
    );
    // 已终结的发布不进入批次，但账目仍可查。
    assert.equal(tracker.getRecord(done)?.terminalStatus, 'acknowledged');
  });

  it('未知通道拒绝 ChannelNotOpenError；无未终结发布时立即返回空批次', async () => {
    const tracker = createTracker();
    await assert.rejects(
      tracker.waitForChannelSettlements(['ch-1', 'ghost']),
      ChannelNotOpenError,
    );

    const batches = await tracker.waitForChannelSettlements(['ch-1']);
    assert.equal(batches.length, 1);
    assert.equal(batches[0]?.channelId, 'ch-1');
    assert.equal(batches[0]?.generation, 1);
    assert.deepEqual(batches[0]?.settlements, []);
  });

  it('AbortSignal 取消批量等待不影响账目，dispose 拒绝进行中的批量等待', async () => {
    const tracker = createTracker();
    const m1 = publish(tracker, 'ch-1', 'm1');

    const ac = new AbortController();
    const cancelled = tracker.waitForChannelSettlements(['ch-1'], ac.signal);
    ac.abort();
    await assert.rejects(cancelled, WaitCancelledError);

    // 取消不影响账目：发布正常终结一次。
    assert.equal(tracker.getRecord(m1)?.phase, 'pending');
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });
    assert.equal(tracker.getRecord(m1)?.terminalStatus, 'acknowledged');

    // dispose 拒绝进行中的批量等待，账目保留。
    const m2 = publish(tracker, 'ch-1', 'm2');
    const waiting = tracker.waitForChannelSettlements(['ch-1']);
    tracker.dispose();
    await assert.rejects(waiting, /disposed/);
    assert.equal(tracker.getRecord(m2)?.phase, 'pending');
  });

  it('适配器转发批量等待', async () => {
    const tracker = createTracker();
    const transport = new InMemoryTransportAdapter(tracker);
    const handle = transport.publish({ messageId: 'm' });

    const wait = transport.waitForChannelSettlements(['ch-1']);
    transport.emitAck('ch-1', 1, false);

    const batches = await wait;
    assert.equal(batches[0]?.settlements[0]?.publishId, handle.publishId);
    assert.equal(batches[0]?.settlements[0]?.terminalStatus, 'acknowledged');
  });
});

describe('多通道并行与同标识重开', () => {
  it('keepCurrentOpen 保持当前通道开放；同标识仍开放时拒绝重开', () => {
    const tracker = createTracker();
    const a1 = publish(tracker, 'ch-1', 'a1');

    tracker.openChannel('ch-2', { keepCurrentOpen: true });
    assert.equal(tracker.currentChannelId, 'ch-2');
    // 旧通道仍开放，可继续接纳与确认，序号在各自通道内递增。
    const a2 = publish(tracker, 'ch-1', 'a2');
    assert.equal(tracker.getRecord(a2)?.deliverySeq, 2);
    tracker.notifyAck({ channelId: 'ch-1', deliverySeq: 1, multiple: false });
    assert.equal(tracker.getRecord(a1)?.terminalStatus, 'acknowledged');

    // 同标识仍开放：拒绝重开。
    assert.throws(() => tracker.openChannel('ch-2'), /already exists/);
    assert.throws(
      () => tracker.openChannel('ch-2', { keepCurrentOpen: true }),
      /already exists/,
    );
  });

  it('默认 openChannel 仍自动关闭当前开放通道（既有行为保留）', () => {
    const tracker = createTracker();
    tracker.openChannel('ch-2', { keepCurrentOpen: true });
    const b1 = publish(tracker, 'ch-2', 'b1');

    // 默认行为：开新通道时关闭当前通道（ch-2），其未终结发布转为不确定。
    tracker.openChannel('ch-3');
    assert.equal(tracker.getRecord(b1)?.terminalStatus, 'channel-closed-indeterminate');
    assert.equal(tracker.currentChannelId, 'ch-3');
    assert.equal(tracker.currentGeneration, 3);
  });
});
