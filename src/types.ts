/**
 * 协议级终结状态（一条发布在账目上只会进入其中之一，且只进入一次）。
 *
 * - acknowledged / nacked：由当前通道的 basic.ack / basic.nack 终结。
 * - channel-closed-indeterminate：通道关闭时仍未终结，结果不确定。
 *
 * 注意：basic.return 不是终结状态。退回事实单独记录，可与上述任一终结状态共存。
 */
export type TerminalStatus =
  | 'acknowledged'
  | 'nacked'
  | 'channel-closed-indeterminate';

/**
 * 发布生命周期阶段。
 *
 * - prepared：已生成内部发布标识并计入容量，但传输适配器尚未接纳（无通道序号）。
 * - pending：已被传输接纳，取得本通道从 1 开始递增的 deliverySeq，等待确认。
 * 两个阶段都占用未确认数量上限；prepared 阶段通道关闭同样得到不确定结果。
 */
export type PublishPhase = 'prepared' | 'pending' | 'terminal';

/** basic.return 带回的退回原因，原样保留给发布方查询。 */
export interface ReturnReason {
  /** AMQP reply code，例如 312（无路由）。 */
  readonly code: number;
  /** AMQP reply text。 */
  readonly text: string;
  /** 可选的退回时刻 broker 时间戳/本库接收时间。 */
  readonly receivedAt: number;
}

/**
 * 一条发布的完整账目记录，协议终结后仍然保留，供发布方与诊断查询。
 */
export interface PublishRecord {
  /** 每次发送独立的内部发布标识，用于退回/确认事件关联。 */
  readonly publishId: string;
  /** 业务 messageId，可以在多次发送间重复。 */
  readonly messageId: string;
  /** 可选业务键（routing key 等），仅作查询辅助。 */
  readonly routingKey?: string;
  /** 所属通道代次（第几个通道，从 1 开始）。 */
  readonly generation: number;
  /** 所属通道标识。 */
  readonly channelId: string;
  /** 通道内从 1 开始递增的序号；未被接纳前为 null。 */
  readonly deliverySeq: number | null;
  /** 当前阶段。 */
  readonly phase: PublishPhase;
  /** 终结状态；未终结为 null。 */
  readonly terminalStatus: TerminalStatus | null;
  /** basic.ack / basic.nack 上的 multiple 标记；不确定终结为 null。 */
  readonly settledByMultiple: boolean | null;
  /** 退回原因；未退回为 null。终结后仍保留，不会被后续 ack 抹掉。 */
  readonly returned: ReturnReason | null;
  /** 终结时间（毫秒时间戳）；未终结为 null。 */
  readonly settledAt: number | null;
  /** 创建（prepare）时间。 */
  readonly createdAt: number;
}

/** preparePublish 的输入。 */
export interface PreparePublishInput {
  /** 业务 messageId，允许重复。 */
  messageId: string;
  routingKey?: string;
  /** 显式指定目标通道；缺省使用当前开放通道。 */
  channelId?: string;
}

/** preparePublish 的结果。 */
export interface PreparedPublish {
  publishId: string;
  generation: number;
  channelId: string;
}

/** 传输适配器接纳发布事件：只有接纳时才取得通道序号。 */
export interface AcceptedEvent {
  channelId: string;
  /** preparePublish 取得的内部发布标识。 */
  publishId: string;
  /**
   * 通道内序号。缺省时由跟踪器按接纳顺序分配；
   * 适配器也可以显式提供（例如透传真实库的序号），但必须严格递增、不得重复。
   */
  deliverySeq?: number;
}

/** basic.return 事件，按内部发布标识关联。 */
export interface ReturnEvent {
  channelId: string;
  publishId: string;
  code: number;
  text: string;
}

/** basic.ack / basic.nack 公共结构。 */
export interface ConfirmEvent {
  channelId: string;
  /** broker 下发的 deliveryTag（通道序号）。 */
  deliverySeq: number;
  /** multiple 为真表示覆盖该序号以内全部未决发布；序号 0 表示全部未决。 */
  multiple: boolean;
}

/** 通道关闭事件。 */
export interface ChannelClosedEvent {
  channelId: string;
  /** 关闭原因码，可选。 */
  replyCode?: number;
  /** 关闭原因文本，可选。 */
  replyText?: string;
}

/** 等待者收到的终结结算。 */
export interface Settlement {
  publishId: string;
  terminalStatus: TerminalStatus;
  settledByMultiple: boolean | null;
  returned: ReturnReason | null;
  settledAt: number;
}

/**
 * 一次跨通道等待（waitForChannelSettlements）按通道返回的结算批次。
 *
 * 批次在登记时固定：只含该通道当前代次中已 prepare 且尚未终结的发布；
 * 登记之后的新发布、以及同标识重开后的新代次发布，都不进入本批次的结束条件。
 */
export interface ChannelSettlementBatch {
  /** 通道标识。 */
  readonly channelId: string;
  /** 登记时该通道的代次。 */
  readonly generation: number;
  /** 登记时选中的发布逐条结算结果，按登记（创建）顺序。 */
  readonly settlements: Settlement[];
}

/** 进入通道诊断的异常/迟到事件分类。 */
export type DiagnosticKind =
  | 'late-accepted'
  | 'late-return'
  | 'late-ack'
  | 'late-nack'
  | 'late-close'
  | 'ignored-accepted'
  | 'ignored-return'
  | 'ignored-ack'
  | 'ignored-nack'
  | 'duplicate-return';

/** 诊断中保留的一条原始事件（不改动任何发布账目）。 */
export interface DiagnosticEvent {
  readonly kind: DiagnosticKind;
  readonly generation: number;
  readonly at: number;
  readonly payload: unknown;
  readonly reason: string;
}

/** 单个通道的诊断视图。 */
export interface ChannelDiagnostics {
  readonly channelId: string;
  readonly generation: number;
  readonly open: boolean;
  readonly lastDeliverySeq: number;
  /** 旧通道关闭后才到达的事件。 */
  readonly lateEvents: readonly DiagnosticEvent[];
  /** 通道开放但无法关联/无效的事件。 */
  readonly ignoredEvents: readonly DiagnosticEvent[];
}

/** 等待被取消时抛出的错误。 */
export class WaitCancelledError extends Error {
  readonly publishId: string;
  constructor(publishId: string) {
    super(`Wait for publish ${publishId} was cancelled by the caller`);
    this.name = 'WaitCancelledError';
    this.publishId = publishId;
  }
}

/** 容量已满，传输接纳新发布之前触发的背压错误。 */
export class BackpressureError extends Error {
  readonly limit: number;
  readonly inFlight: number;
  constructor(limit: number, inFlight: number) {
    super(
      `Publish backpressure: unconfirmed limit ${limit} reached (${inFlight} in flight)`,
    );
    this.name = 'BackpressureError';
    this.limit = limit;
    this.inFlight = inFlight;
  }
}

/** 通道已关闭或不存在。 */
export class ChannelNotOpenError extends Error {
  readonly channelId: string;
  constructor(channelId: string) {
    super(`Channel ${channelId} is not open`);
    this.name = 'ChannelNotOpenError';
    this.channelId = channelId;
  }
}

/** 内部发布标识冲突或无法关联。 */
export class UnknownPublishError extends Error {
  readonly publishId: string;
  constructor(publishId: string) {
    super(`Unknown publish id: ${publishId}`);
    this.name = 'UnknownPublishError';
    this.publishId = publishId;
  }
}
