/**
 * 公共类型定义。
 *
 * 模型：
 * - 连接（connection）与请求（request）都携带代次（generation / epoch）身份。
 * - 每条连接内请求序号 seq 从 1 开始单调递增，连接重新注册时序号重新计数。
 * - 请求执行（handler）、分块写出（writeChunk）、连接关闭（close/forceClose）
 *   全部由调用方提供的异步适配器承担，本模块只负责编排与状态机。
 */

/** 写出的数据块。 */
export type Chunk = string | Uint8Array;

/**
 * 请求的唯一终态。一个请求在整个生命周期内只能进入其中一种，且只进入一次。
 * - completed   ：handler 正常结束，响应尾块 end() 已终结。
 * - failed      ：handler 抛出/拒绝，终态由模块兜底落定。
 * - cancelled   ：最终期限到期时请求仍在队列中（尚未开始执行）或执行中，被 abort 取消。
 * - forceClosed ：传输强制关闭先于其它终态落定。
 */
export type TerminalKind = "completed" | "failed" | "cancelled" | "forceClosed";

export type RequestStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "forceClosed";

export type ConnectionStatus = "active" | "closing" | "closed";

/** 连接的代次化身份。 */
export interface ConnectionId {
  /** 连接逻辑标识，重注册时复用同一 id 但 generation 递增。 */
  id: string;
  /** 连接代次，新连接或同名重注册均递增。 */
  generation: number;
}

/** 请求的代次化身份：连接身份 + 连接内递增序号。 */
export interface RequestId {
  connection: ConnectionId;
  seq: number;
}

/** GOAWAY（停止接纳）通知，按各连接最后已接纳序号发出。 */
export interface GoAwayNotice {
  connection: ConnectionId;
  /** 该连接最后一个被接纳的请求序号；没有请求过则为 0。 */
  lastAcceptedSeq: number;
  /** 当前排清代次（drain epoch），便于适配器做对账。 */
  drainEpoch: number;
}

/**
 * 传输适配器：负责 GOAWAY 通知、分块写出与连接关闭。
 * 所有方法均为异步，模块会在其 Promise 落定后推进状态机；
 * 适配器“尚未退出”期间，模块不会宣称全部清理完成。
 */
export interface TransportAdapter {
  /** 发出停止接纳通知（GOAWAY）。 */
  sendGoAway(notice: GoAwayNotice): Promise<void>;
  /** 写出一个响应数据块。 */
  writeChunk(request: RequestId, chunk: Chunk): Promise<void>;
  /** 写出响应尾块，终结该请求的响应流。 */
  endResponse(request: RequestId): Promise<void>;
  /** 优雅关闭连接。 */
  close(connection: ConnectionId): Promise<void>;
  /** 强制关闭传输（最终期限到期后调用）。 */
  forceClose(connection: ConnectionId): Promise<void>;
}

/** 交给请求处理函数的上下文：分块写出、尾块终结与取消信号。 */
export interface RequestContext {
  request: RequestId;
  /** 到期强制关闭或外部中止时变为 aborted。 */
  signal: AbortSignal;
  write(chunk: Chunk): Promise<void>;
  end(): Promise<void>;
}

/** 请求处理函数由调用方提供；它的返回不代表响应已完成（可能还有块在写）。 */
export type RequestHandler = (ctx: RequestContext) => Promise<void>;

/** 执行适配器：把一个已接纳请求交给处理函数执行。 */
export interface ExecutionAdapter {
  run(handler: RequestHandler, ctx: RequestContext): Promise<void>;
}

/** 成功接纳的连接句柄。 */
export interface AcceptedConnection {
  ok: true;
  connection: ConnectionId;
}

/** 接纳被拒绝（已越过接纳边界，或同名连接已存在）。 */
export interface RejectedConnection {
  ok: false;
  reason: "draining" | "alreadyExists";
  drainEpoch: number;
}

export type AcceptConnectionResult = AcceptedConnection | RejectedConnection;

/** 成功接纳的请求句柄。 */
export interface AcceptedRequest {
  ok: true;
  request: RequestId;
  /** 该请求最终落定（进入唯一终态）后 resolve。 */
  done: Promise<TerminalKind>;
}

/** 越过接纳边界的请求会拿到明确拒绝。 */
export interface RejectedRequest {
  ok: false;
  reason: "draining" | "unknownConnection";
  drainEpoch: number;
  /** 拒绝时刻该连接最后已接纳序号，便于调用方对账。 */
  lastAcceptedSeq: number;
}

export type AcceptRequestResult = AcceptedRequest | RejectedRequest;

/** 单连接视角的状态快照。 */
export interface ConnectionInfo {
  connection: ConnectionId;
  /** 接纳时确定的连接组。 */
  group: string;
  status: ConnectionStatus;
  lastAcceptedSeq: number;
  queued: number;
  running: number;
  /** 仍在等待适配器落定的写出操作数。 */
  outstandingWrites: number;
  goAwaySent: boolean;
  closeKind: "none" | "graceful" | "force";
}

/** 请求视角的状态快照。 */
export interface RequestInfo {
  request: RequestId;
  status: RequestStatus;
  terminal: TerminalKind | null;
  responseEnded: boolean;
  outstandingWrites: number;
}

/** 排空进度查询结果——连接关闭与后台执行清理两个维度分别反映。 */
export interface DrainStatus {
  /** 全局排空是否已开始（任一组级排空不置位此标志）。 */
  draining: boolean;
  /** 每次开始排空（全局或按组）递增（首个排空 epoch 为 1）。 */
  drainEpoch: number;
  /** 全局排空的绝对截止时间；未发起全局排空时为 null。 */
  deadlineMs: number | null;
  /** 已发起组级排空的组及其绝对截止时间（重复组排空只缩短）。 */
  drainedGroups: Record<string, number>;
  connectionsTotal: number;
  connectionsClosed: number;
  /** 适配器尚未退出时（还有连接未关闭）一定为 false。 */
  allConnectionsClosed: boolean;
  requestsAccepted: number;
  requestsTerminal: number;
  executionsStarted: number;
  executionsExited: number;
  /** 仍在执行（含队列中）的请求数。 */
  executionsPending: number;
  /**
   * 全部清理完成：连接全部关闭、所有执行已退出、
   * 且没有任何传输适配器操作（写/尾块/关闭）尚未落定。
   */
  fullyCleaned: boolean;
  /** 代次守卫拦下的迟到回调次数（旧代次写出/关闭等）。 */
  staleCallbacks: number;
  /** 仍在飞行中的传输适配器操作总数。 */
  transportOpsInFlight: number;
  terminals: Record<TerminalKind, number>;
}

/** 构造排空协调器的参数。 */
export interface CoordinatorOptions {
  transport: TransportAdapter;
  execution: ExecutionAdapter;
  /** 每连接执行并发，默认 16；测试可设为 1 以观察“仍在执行队列中”的请求。 */
  concurrency?: number;
  /**
   * 调度器，默认基于 setImmediate/clearImmediate（截止时间）与
   * queueMicrotask（队列泵送）。测试可注入手动调度器做确定性交错。
   */
  scheduler?: Scheduler;
  /** 时钟，默认 Date.now；测试可注入虚拟时钟。 */
  now?: () => number;
}

/** 可注入的调度器：延迟任务（截止时间）与微任务。 */
export interface Scheduler {
  /** 延迟任务，返回不透明句柄。 */
  setTimeout(fn: () => void, ms: number): number | NodeJS.Timeout | object;
  clearTimeout(handle: number | NodeJS.Timeout | object): void;
  /** 微任务，用于把已接纳请求异步泵入执行队列。 */
  queueMicrotask(fn: () => void): void;
}

/** 按组排空的结果。 */
export interface GroupDrainResult {
  group: string;
  /** 本次组排空的排清代次。 */
  drainEpoch: number;
  /** 该组当前生效的绝对截止时间（重复组排空只缩短）。 */
  deadlineMs: number;
  /** 本次被纳入排空（存在且尚未关闭）的连接数。 */
  connections: number;
}
