import { randomUUID } from 'node:crypto';
import {
  BackpressureError,
  ChannelNotOpenError,
  UnknownPublishError,
  WaitCancelledError,
} from './types.ts';
import type {
  AcceptedEvent,
  ChannelClosedEvent,
  ChannelDiagnostics,
  ConfirmEvent,
  DiagnosticEvent,
  DiagnosticKind,
  PreparePublishInput,
  PreparedPublish,
  PublishRecord,
  ReturnEvent,
  ReturnReason,
  Settlement,
  TerminalStatus,
} from './types.ts';

export interface ConfirmTrackerOptions {
  /** 未确认发布数量上限；preparePublish 在接纳新发布前据此返回背压。 */
  maxUnconfirmed: number;
  /** 第一个通道的标识，缺省为 "channel-1"。 */
  initialChannelId?: string;
  /** 注入时钟，测试用。 */
  now?: () => number;
  /** 注入内部发布标识生成器，测试用。 */
  generateId?: () => string;
}

interface MutableRecord {
  publishId: string;
  messageId: string;
  routingKey?: string;
  generation: number;
  channelId: string;
  deliverySeq: number | null;
  phase: 'prepared' | 'pending' | 'terminal';
  terminalStatus: TerminalStatus | null;
  settledByMultiple: boolean | null;
  returned: ReturnReason | null;
  settledAt: number | null;
  createdAt: number;
}

interface ChannelState {
  channelId: string;
  generation: number;
  open: boolean;
  /** 本通道从一开始递增的序号，只在传输接纳时分配。 */
  lastDeliverySeq: number;
  /** 本通道所有未终结的发布（含 prepared 与 pending）。 */
  pending: Set<MutableRecord>;
  lateEvents: DiagnosticEvent[];
  ignoredEvents: DiagnosticEvent[];
}

interface Waiter {
  resolve: (settlement: Settlement) => void;
  reject: (error: Error) => void;
}

export interface TerminalListener {
  (record: PublishRecord, settlement: Settlement): void;
}

export interface ReturnListener {
  (record: PublishRecord, reason: ReturnReason): void;
}

/**
 * 发布确认跟踪器。
 *
 * 设计要点：
 * - 每次发送都有独立内部发布标识（publishId），basic.return 按它关联；业务 messageId 可重复。
 * - 传输适配器接纳（notifyAccepted）时才分配本通道从 1 递增的 deliverySeq。
 * - 确认状态（ack/nack/不确定）与退回事实分别记录，ack 不会抹掉已发生的 return。
 * - multiple 覆盖序号以内全部未决；multiple=true 且序号 0 覆盖通道全部未决（含未接纳的）。
 * - 每条发布只终结一次，终结通知只发一次；账目保留到通道/跟踪器生命周期结束。
 * - 通道关闭使未终结发布进入不确定状态；新通道是新代次并重新编号；
 *   旧通道的迟到事件只进入原通道诊断，不改动账目。
 * - 等待者可取消，取消不影响账目与容量占用；容量满时在接纳前背压。
 */
export class ConfirmTracker {
  readonly #maxUnconfirmed: number;
  readonly #now: () => number;
  readonly #generateId: () => string;

  #channels = new Map<string, ChannelState>();
  #currentChannel: ChannelState | null = null;

  #recordsById = new Map<string, MutableRecord>();
  /** 业务 messageId -> 全部发送记录（含重复 messageId），按创建顺序。 */
  #recordsByMessageId = new Map<string, MutableRecord[]>();

  #waiters = new Map<string, Waiter[]>();
  #terminalListeners = new Set<TerminalListener>();
  #returnListeners = new Set<ReturnListener>();

  /** 当前已占用容量：所有通道中未终结（prepared + pending）的发布数。 */
  #unconfirmedCount = 0;
  #disposed = false;

  constructor(options: ConfirmTrackerOptions) {
    if (!Number.isInteger(options.maxUnconfirmed) || options.maxUnconfirmed <= 0) {
      throw new TypeError('maxUnconfirmed must be a positive integer');
    }
    this.#maxUnconfirmed = options.maxUnconfirmed;
    this.#now = options.now ?? (() => Date.now());
    this.#generateId = options.generateId ?? (() => randomUUID());
    this.openChannel(options.initialChannelId ?? 'channel-1');
  }

  // ---------------------------------------------------------------- 通道管理

  /**
   * 开放新一代通道并重新编号。旧通道若仍开放会先按通道关闭处理，
   * 其未终结发布进入不确定状态。
   */
  openChannel(channelId: string): void {
    if (this.#disposed) {
      throw new Error('ConfirmTracker has been disposed');
    }
    if (this.#channels.has(channelId)) {
      throw new Error(`Channel ${channelId} already exists`);
    }
    if (this.#currentChannel?.open) {
      this.closeChannel({ channelId: this.#currentChannel.channelId });
    }
    const generation = this.#channels.size + 1;
    const state: ChannelState = {
      channelId,
      generation,
      open: true,
      lastDeliverySeq: 0,
      pending: new Set(),
      lateEvents: [],
      ignoredEvents: [],
    };
    this.#channels.set(channelId, state);
    this.#currentChannel = state;
  }

  /**
   * 通道关闭：该通道全部未终结发布以“不确定”终结一次；
   * 通道标记关闭，之后到达的事件只进诊断。
   */
  closeChannel(event: ChannelClosedEvent): void {
    const state = this.#channels.get(event.channelId);
    if (!state) {
      throw new ChannelNotOpenError(event.channelId);
    }
    if (!state.open) {
      // 重复关闭：旧通道的迟到事件只能进入原通道诊断。
      this.#pushDiagnostic(state, 'late-close', event, 'channel already closed');
      return;
    }
    state.open = false;
    if (this.#currentChannel === state) {
      this.#currentChannel = null;
    }
    // 快照后逐条终结：每条发布只终结一次。
    const inflight = [...state.pending];
    for (const record of inflight) {
      this.#settle(record, 'channel-closed-indeterminate', null, state);
    }
  }

  /** 当前开放通道标识；无开放通道时为 null。 */
  get currentChannelId(): string | null {
    return this.#currentChannel?.channelId ?? null;
  }

  /** 当前代次（通道序号，从 1 开始）。 */
  get currentGeneration(): number | null {
    return this.#currentChannel?.generation ?? null;
  }

  // ---------------------------------------------------------------- 发布入口

  /**
   * 登记一次发送。在传输适配器接纳之前调用：
   * 生成独立内部发布标识并立即占用一个未确认容量名额。
   * 容量已满时在接纳新发布前抛出 BackpressureError。
   */
  preparePublish(input: PreparePublishInput): PreparedPublish {
    if (this.#disposed) {
      throw new Error('ConfirmTracker has been disposed');
    }
    const channelId = input.channelId ?? this.#currentChannel?.channelId;
    if (!channelId) {
      throw new ChannelNotOpenError('(no open channel)');
    }
    const state = this.#channels.get(channelId);
    if (!state || !state.open) {
      throw new ChannelNotOpenError(channelId);
    }

    // 背压检查发生在接纳新发布之前。
    if (this.#unconfirmedCount >= this.#maxUnconfirmed) {
      throw new BackpressureError(this.#maxUnconfirmed, this.#unconfirmedCount);
    }

    const publishId = this.#generateId();
    const record: MutableRecord = {
      publishId,
      messageId: input.messageId,
      generation: state.generation,
      channelId,
      deliverySeq: null,
      phase: 'prepared',
      terminalStatus: null,
      settledByMultiple: null,
      returned: null,
      settledAt: null,
      createdAt: this.#now(),
    };
    if (input.routingKey !== undefined) {
      record.routingKey = input.routingKey;
    }

    this.#recordsById.set(publishId, record);
    const list = this.#recordsByMessageId.get(input.messageId);
    if (list) {
      list.push(record);
    } else {
      this.#recordsByMessageId.set(input.messageId, [record]);
    }
    state.pending.add(record);
    this.#unconfirmedCount++;

    return { publishId, generation: state.generation, channelId };
  }

  /**
   * 传输适配器接纳发布：此时才取得本通道递增序号，发布从 prepared 进入 pending。
   */
  notifyAccepted(event: AcceptedEvent): void {
    const state = this.#channels.get(event.channelId);
    if (!state) {
      this.#pushOrphanDiagnostic(
        event.channelId,
        'ignored-accepted',
        event,
        'unknown channel',
      );
      return;
    }
    if (!state.open) {
      this.#pushDiagnostic(state, 'late-accepted', event, 'channel already closed');
      return;
    }
    const record = this.#recordsById.get(event.publishId);
    if (!record) {
      this.#pushDiagnostic(state, 'ignored-accepted', event, 'unknown publishId');
      return;
    }
    if (record.channelId !== event.channelId) {
      this.#pushDiagnostic(
        state,
        'ignored-accepted',
        event,
        'publishId belongs to another channel',
      );
      return;
    }
    if (record.phase === 'terminal') {
      this.#pushDiagnostic(
        state,
        'ignored-accepted',
        event,
        'publish already terminal',
      );
      return;
    }
    if (record.phase === 'pending') {
      this.#pushDiagnostic(
        state,
        'ignored-accepted',
        event,
        'publish already accepted',
      );
      return;
    }

    let seq: number;
    if (event.deliverySeq === undefined) {
      seq = state.lastDeliverySeq + 1;
    } else {
      if (!Number.isInteger(event.deliverySeq) || event.deliverySeq <= 0) {
        this.#pushDiagnostic(
          state,
          'ignored-accepted',
          event,
          'deliverySeq must be a positive integer',
        );
        return;
      }
      if (event.deliverySeq <= state.lastDeliverySeq) {
        this.#pushDiagnostic(
          state,
          'ignored-accepted',
          event,
          'deliverySeq is not strictly increasing',
        );
        return;
      }
      seq = event.deliverySeq;
    }
    state.lastDeliverySeq = seq;
    record.deliverySeq = seq;
    record.phase = 'pending';
  }

  // ---------------------------------------------------------------- basic.return

  /**
   * basic.return：按内部发布标识关联，只记录退回事实，不终结发布。
   * 退回先于确认到达；后续 ack/nack 不会抹掉该事实。
   */
  notifyReturn(event: ReturnEvent): void {
    const state = this.#channels.get(event.channelId);
    if (!state) {
      this.#pushOrphanDiagnostic(
        event.channelId,
        'ignored-return',
        event,
        'unknown channel',
      );
      return;
    }
    if (!state.open) {
      this.#pushDiagnostic(state, 'late-return', event, 'channel already closed');
      return;
    }
    const record = this.#recordsById.get(event.publishId);
    if (!record || record.channelId !== event.channelId) {
      this.#pushDiagnostic(state, 'ignored-return', event, 'unknown publishId');
      return;
    }
    if (record.returned) {
      // 重复退回：保留第一次事实，重复事件进诊断。
      this.#pushDiagnostic(state, 'duplicate-return', event, 'return already recorded');
      return;
    }
    const reason: ReturnReason = {
      code: event.code,
      text: event.text,
      receivedAt: this.#now(),
    };
    record.returned = reason;
    const snapshot = this.#snapshot(record);
    for (const listener of this.#returnListeners) {
      listener(snapshot, reason);
    }
  }

  // ---------------------------------------------------------------- ack / nack

  /** basic.ack：multiple 语义见 settle 说明。 */
  notifyAck(event: ConfirmEvent): void {
    this.#confirm(event, 'acknowledged', 'ack', 'late-ack', 'ignored-ack');
  }

  /** basic.nack：与 ack 相同的 multiple 覆盖语义，终结状态记为 nacked。 */
  notifyNack(event: ConfirmEvent): void {
    this.#confirm(event, 'nacked', 'nack', 'late-nack', 'ignored-nack');
  }

  #confirm(
    event: ConfirmEvent,
    status: TerminalStatus,
    label: string,
    lateKind: DiagnosticKind,
    ignoredKind: DiagnosticKind,
  ): void {
    const state = this.#channels.get(event.channelId);
    if (!state) {
      this.#pushOrphanDiagnostic(
        event.channelId,
        ignoredKind,
        event,
        'unknown channel',
      );
      return;
    }
    if (!state.open) {
      // 旧通道的迟到确认只能进入原通道诊断。
      this.#pushDiagnostic(state, lateKind, event, 'channel already closed');
      return;
    }
    if (!Number.isInteger(event.deliverySeq) || event.deliverySeq < 0) {
      this.#pushDiagnostic(state, ignoredKind, event, 'invalid deliverySeq');
      return;
    }

    if (event.multiple && event.deliverySeq === 0) {
      // multiple=true 且序号 0：本通道全部未决发布（含未接纳的 prepared）。
      const all = [...state.pending];
      for (const record of all) {
        this.#settle(record, status, true, state);
      }
      return;
    }

    if (event.multiple) {
      // 覆盖该序号以内全部未决发布。逐条终结，已终结的不在 pending 集合中，天然只终结一次。
      const covered = [...state.pending].filter(
        (record) => record.deliverySeq !== null && record.deliverySeq <= event.deliverySeq,
      );
      for (const record of covered) {
        this.#settle(record, status, true, state);
      }
      return;
    }

    // 单条确认：乱序也只按序号精确匹配一次。
    const target = this.#findBySeq(state, event.deliverySeq);
    if (!target) {
      this.#pushDiagnostic(
        state,
        ignoredKind,
        event,
        `no pending ${label} for deliverySeq ${event.deliverySeq}`,
      );
      return;
    }
    this.#settle(target, status, false, state);
  }

  #findBySeq(state: ChannelState, seq: number): MutableRecord | null {
    for (const record of state.pending) {
      if (record.deliverySeq === seq) {
        return record;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- 终结处理

  /**
   * 终结一条发布。pending 集合保证同一条发布只会被处理一次：
   * 终结即从集合移除并释放容量，重复/范围重叠的确认找不到它。
   */
  #settle(
    record: MutableRecord,
    status: TerminalStatus,
    multiple: boolean | null,
    state: ChannelState,
  ): void {
    if (record.phase === 'terminal') {
      return;
    }
    record.phase = 'terminal';
    record.terminalStatus = status;
    record.settledByMultiple = multiple;
    record.settledAt = this.#now();
    state.pending.delete(record);
    this.#unconfirmedCount--;

    const snapshot = this.#snapshot(record);
    const settlement: Settlement = {
      publishId: record.publishId,
      terminalStatus: status,
      settledByMultiple: multiple,
      returned: record.returned,
      settledAt: record.settledAt,
    };

    // 同一发布只产生一次终结通知。
    const waiters = this.#waiters.get(record.publishId);
    if (waiters) {
      this.#waiters.delete(record.publishId);
      for (const waiter of waiters) {
        waiter.resolve(settlement);
      }
    }
    for (const listener of this.#terminalListeners) {
      listener(snapshot, settlement);
    }
  }

  // ---------------------------------------------------------------- 等待与订阅

  /**
   * 等待一条发布协议终结。AbortSignal 触发时只取消等待者：
   * 发布账目保留、继续占用未确认容量，终结通知仍只发一次（不再发给已取消者）。
   */
  waitForSettlement(
    publishId: string,
    signal?: AbortSignal,
  ): Promise<Settlement> {
    const record = this.#recordsById.get(publishId);
    if (!record) {
      return Promise.reject(new UnknownPublishError(publishId));
    }
    if (record.phase === 'terminal' && record.settledAt !== null) {
      return Promise.resolve(this.#toSettlement(record));
    }
    if (signal?.aborted) {
      return Promise.reject(new WaitCancelledError(publishId));
    }

    return new Promise<Settlement>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject };
      const list = this.#waiters.get(publishId);
      if (list) {
        list.push(waiter);
      } else {
        this.#waiters.set(publishId, [waiter]);
      }

      if (!signal) {
        return;
      }
      const onAbort = (): void => {
        const current = this.#waiters.get(publishId);
        if (current) {
          const index = current.indexOf(waiter);
          if (index >= 0) {
            current.splice(index, 1);
            if (current.length === 0) {
              this.#waiters.delete(publishId);
            }
          }
        }
        signal.removeEventListener('abort', onAbort);
        reject(new WaitCancelledError(publishId));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** 订阅终结通知；返回取消订阅函数。每条发布至多触发一次。 */
  onTerminal(listener: TerminalListener): () => void {
    this.#terminalListeners.add(listener);
    return () => this.#terminalListeners.delete(listener);
  }

  /** 订阅退回事件；返回取消订阅函数。退回不终结发布，可与终结通知分别到达。 */
  onReturn(listener: ReturnListener): () => void {
    this.#returnListeners.add(listener);
    return () => this.#returnListeners.delete(listener);
  }

  // ---------------------------------------------------------------- 查询

  /** 按内部发布标识查询账目（messageId 相同的两次发送各自独立可查）。 */
  getRecord(publishId: string): PublishRecord | null {
    const record = this.#recordsById.get(publishId);
    return record ? this.#snapshot(record) : null;
  }

  /** 按业务 messageId 查询全部发送记录，包括 messageId 重复的独立发送。 */
  getRecordsByMessageId(messageId: string): PublishRecord[] {
    const list = this.#recordsByMessageId.get(messageId);
    return list ? list.map((record) => this.#snapshot(record)) : [];
  }

  /** 全部账目快照（诊断/对账用）。 */
  getAllRecords(): PublishRecord[] {
    return [...this.#recordsById.values()].map((record) => this.#snapshot(record));
  }

  /** 当前未确认（未终结）数量。 */
  get unconfirmedCount(): number {
    return this.#unconfirmedCount;
  }

  /** 未确认数量上限。 */
  get maxUnconfirmed(): number {
    return this.#maxUnconfirmed;
  }

  /** 通道诊断视图；旧通道的迟到事件与开放通道的无效事件分别列出。 */
  getChannelDiagnostics(channelId: string): ChannelDiagnostics | null {
    const state = this.#channels.get(channelId);
    if (!state) {
      return null;
    }
    return {
      channelId: state.channelId,
      generation: state.generation,
      open: state.open,
      lastDeliverySeq: state.lastDeliverySeq,
      lateEvents: [...state.lateEvents],
      ignoredEvents: [...state.ignoredEvents],
    };
  }

  /** 全部通道诊断。 */
  getAllChannelDiagnostics(): ChannelDiagnostics[] {
    return [...this.#channels.values()].map((state) => ({
      channelId: state.channelId,
      generation: state.generation,
      open: state.open,
      lastDeliverySeq: state.lastDeliverySeq,
      lateEvents: [...state.lateEvents],
      ignoredEvents: [...state.ignoredEvents],
    }));
  }

  // ---------------------------------------------------------------- 生命周期

  /** 释放跟踪器：未终结等待者收到失败；账目保留可查，事件不再受理。 */
  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    for (const [publishId, waiters] of this.#waiters) {
      this.#waiters.delete(publishId);
      for (const waiter of waiters) {
        waiter.reject(new Error(`ConfirmTracker disposed while waiting for ${publishId}`));
      }
    }
    this.#terminalListeners.clear();
    this.#returnListeners.clear();
    this.#currentChannel = null;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  // ---------------------------------------------------------------- 内部工具

  #toSettlement(record: MutableRecord): Settlement {
    return {
      publishId: record.publishId,
      terminalStatus: record.terminalStatus as TerminalStatus,
      settledByMultiple: record.settledByMultiple,
      returned: record.returned,
      settledAt: record.settledAt as number,
    };
  }

  #snapshot(record: MutableRecord): PublishRecord {
    return {
      publishId: record.publishId,
      messageId: record.messageId,
      ...(record.routingKey !== undefined ? { routingKey: record.routingKey } : {}),
      generation: record.generation,
      channelId: record.channelId,
      deliverySeq: record.deliverySeq,
      phase: record.phase,
      terminalStatus: record.terminalStatus,
      settledByMultiple: record.settledByMultiple,
      returned: record.returned,
      settledAt: record.settledAt,
      createdAt: record.createdAt,
    };
  }

  #pushDiagnostic(
    state: ChannelState,
    kind: DiagnosticKind,
    payload: unknown,
    reason: string,
  ): void {
    const entry: DiagnosticEvent = {
      kind,
      generation: state.generation,
      at: this.#now(),
      payload,
      reason,
    };
    if (kind.startsWith('late-') || kind === 'duplicate-return') {
      state.lateEvents.push(entry);
    } else {
      state.ignoredEvents.push(entry);
    }
  }

  /**
   * 未知通道事件没有可归属的通道状态。合成一个只读诊断容器，
   * 保证迟到/异常事件仍然可查且绝不改动任何发布账目。
   */
  #pushOrphanDiagnostic(
    channelId: string,
    kind: DiagnosticKind,
    payload: unknown,
    reason: string,
  ): void {
    const syntheticKey = `orphan:${channelId}`;
    let state = this.#channels.get(syntheticKey);
    if (!state) {
      state = {
        channelId: syntheticKey,
        generation: 0,
        open: false,
        lastDeliverySeq: 0,
        pending: new Set(),
        lateEvents: [],
        ignoredEvents: [],
      };
      this.#channels.set(syntheticKey, state);
    }
    this.#pushDiagnostic(state, kind, payload, reason);
  }
}
