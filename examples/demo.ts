/**
 * 可运行示例：发布确认跟踪器的典型事件流。
 * 运行：node examples/demo.ts
 */
import { ConfirmTracker, InMemoryTransportAdapter } from '../src/index.ts';

const tracker = new ConfirmTracker({ maxUnconfirmed: 4, initialChannelId: 'ch-1' });
const transport = new InMemoryTransportAdapter(tracker);

// 订阅：终结通知每条发布至多一次；退回通知独立于终结。
tracker.onTerminal((record, settlement) => {
  console.log(
    `[terminal] publishId=${record.publishId} seq=${record.deliverySeq} ` +
      `status=${settlement.terminalStatus} returned=${record.returned ? record.returned.code : '-'}`,
  );
});
tracker.onReturn((record, reason) => {
  console.log(`[return]  publishId=${record.publishId} code=${reason.code} text=${reason.text}`);
});

async function main(): Promise<void> {
  // 同一业务 messageId 发送两次，各自取得独立 publishId。
  const h1 = transport.publish({ messageId: 'order-42', routingKey: 'a' });
  const h2 = transport.publish({ messageId: 'order-42', routingKey: 'b' });
  console.log('independent publishIds:', h1.publishId, h2.publishId);

  // h2 先被 broker 退回，随后才收到范围 ack；退回事实不会被抹掉。
  transport.emitReturn({ channelId: 'ch-1', publishId: h2.publishId, code: 312, text: 'NO_ROUTE' });
  transport.emitAck('ch-1', 2, true); // multiple 覆盖序号 1、2

  await Promise.all([h1.settled, h2.settled]);
  console.log('h2 record:', tracker.getRecord(h2.publishId));

  // 通道崩溃：未确认发布结果不确定；新通道新代次、重新编号。
  const h3 = transport.publish({ messageId: 'order-42', routingKey: 'c' });
  transport.emitChannelClosed({ channelId: 'ch-1', replyCode: 320, replyText: 'forced' });
  await h3.settled;

  tracker.openChannel('ch-2');
  const h4 = transport.publish({ messageId: 'order-42', routingKey: 'c-retry' });
  transport.emitAck('ch-2', 1, false);
  await h4.settled;

  // 同一标识重开：ch-1 关闭后可重开为新代次，序号重新从 1 开始；
  // keepCurrentOpen 让 ch-2 保持开放（一条连接上的多条通道并行）。
  tracker.openChannel('ch-1', { keepCurrentOpen: true });
  const h5 = transport.publish({ messageId: 'order-42', routingKey: 'd' }, { channelId: 'ch-2' });

  // 连接关闭前的跨通道批量等待：登记时固定各通道当前代次未终结的发布。
  const drain = transport.waitForChannelSettlements(['ch-1', 'ch-2']);
  // 登记后继续发布不进入本批次。
  const h6 = transport.publish({ messageId: 'order-42', routingKey: 'e' });
  transport.emitAck('ch-2', 2, false);
  const batches = await drain;
  console.log(
    'drained batches:',
    batches.map((b) => `${b.channelId}#${b.generation} -> ${b.settlements.map((s) => s.terminalStatus)}`),
  );
  transport.emitAck('ch-1', 1, false); // h6 在重开后的 ch-1 新代次上独立终结
  await h6.settled;

  console.log('all records for messageId order-42:', tracker.getRecordsByMessageId('order-42').length);
  console.log('old channel diagnostics:', tracker.getChannelDiagnostics('ch-1', 1));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
