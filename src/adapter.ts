import { ConfirmTracker } from './tracker.ts';
import type {
  AcceptedEvent,
  ChannelClosedEvent,
  ChannelSettlementBatch,
  PreparePublishInput,
  ReturnEvent,
  Settlement,
} from './types.ts';

export interface TransportPublishOptions {
  /** 显式目标通道；缺省用跟踪器当前通道。 */
  channelId?: string;
  /** 模拟传输层在接纳前就拒绝（例如帧写入失败），为 true 时不产生 accepted 事件。 */
  rejectAtTransport?: boolean;
  signal?: AbortSignal;
}

export interface TransportPublishHandle {
  publishId: string;
  generation: number;
  channelId: string;
  /** 等待协议终结（ack/nack/通道关闭不确定）。 */
  settled: Promise<Settlement>;
}

/**
 * 调用方适配器：把“发送一条消息”的普通调用翻译成跟踪器的事件流。
 *
 * 流程严格对应协议：
 *   1. preparePublish 取得独立内部发布标识（容量满时在此背压）。
 *   2. 传输层接纳 → notifyAccepted，发布才取得通道递增序号。
 *   3. 后续 basic.return / basic.ack / basic.nack / 通道关闭由测试或真实驱动注入。
 *
 * 该实现是进程内内存版，真实 AMQP 客户端可按同样顺序转发其回调。
 */
export class InMemoryTransportAdapter {
  readonly #tracker: ConfirmTracker;

  constructor(tracker: ConfirmTracker) {
    this.#tracker = tracker;
  }

  get tracker(): ConfirmTracker {
    return this.#tracker;
  }

  /**
   * 阶段一：登记发送并占用容量，但尚未取得通道序号。
   * 适用于需要先拿到 publishId 再驱动真实传输层的调用方。
   */
  prepare(input: PreparePublishInput, options: TransportPublishOptions = {}): TransportPublishHandle {
    const prepared = this.#tracker.preparePublish({
      messageId: input.messageId,
      routingKey: input.routingKey,
      channelId: options.channelId ?? input.channelId,
    });
    const settled = this.#tracker.waitForSettlement(
      prepared.publishId,
      options.signal,
    );
    return {
      publishId: prepared.publishId,
      generation: prepared.generation,
      channelId: prepared.channelId,
      settled,
    };
  }

  /**
   * 阶段二：传输适配器接纳发布，发布取得通道递增序号。
   */
  accept(handle: TransportPublishHandle): void {
    this.#tracker.notifyAccepted({
      channelId: handle.channelId,
      publishId: handle.publishId,
    });
  }

  /**
   * 发送一条业务消息。messageId 允许重复——每次发送都返回独立 publishId。
   * 传输层拒绝时抛出且不产生 accepted，账目仍保留（prepared）直到通道关闭按不确定终结。
   */
  publish(input: PreparePublishInput, options: TransportPublishOptions = {}): TransportPublishHandle {
    const handle = this.prepare(input, options);

    if (options.rejectAtTransport) {
      throw new Error(
        `Transport refused publish ${handle.publishId} before acceptance`,
      );
    }

    this.accept(handle);
    return handle;
  }

  /** 转发传输适配器接纳事件（接纳序号由跟踪器分配，或由事件显式给出）。 */
  emitAccepted(event: AcceptedEvent): void {
    this.#tracker.notifyAccepted(event);
  }

  /** 模拟 broker 退回（basic.return）。 */
  emitReturn(event: ReturnEvent): void {
    this.#tracker.notifyReturn(event);
  }

  /** 模拟 broker 单条/范围确认（basic.ack）。 */
  emitAck(channelId: string, deliverySeq: number, multiple = false): void {
    this.#tracker.notifyAck({ channelId, deliverySeq, multiple });
  }

  /** 模拟 broker 单条/范围否定确认（basic.nack）。 */
  emitNack(channelId: string, deliverySeq: number, multiple = false): void {
    this.#tracker.notifyNack({ channelId, deliverySeq, multiple });
  }

  /** 模拟通道关闭。 */
  emitChannelClosed(event: ChannelClosedEvent): void {
    this.#tracker.closeChannel(event);
  }

  /**
   * 连接关闭前的跨通道批量等待：登记时固定各通道当前代次未终结的发布，
   * 全部终结后按通道逐条返回结算。语义见 ConfirmTracker.waitForChannelSettlements。
   */
  waitForChannelSettlements(
    channelIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<ChannelSettlementBatch[]> {
    return this.#tracker.waitForChannelSettlements(channelIds, signal);
  }
}
