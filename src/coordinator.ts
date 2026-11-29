import { InvalidDrainStateError, UnknownConnectionError, UnknownRequestError } from "./errors.ts";
import {
  createStats,
  WaiterList,
  type ConnectionState,
  type RequestState,
  type Stats,
} from "./internal.ts";
import { defaultScheduler } from "./scheduler.ts";
import type {
  AcceptConnectionResult,
  AcceptRequestResult,
  Chunk,
  ConnectionId,
  ConnectionInfo,
  CoordinatorOptions,
  DrainStatus,
  ExecutionAdapter,
  GroupDrainResult,
  RequestContext,
  RequestHandler,
  RequestId,
  RequestInfo,
  Scheduler,
  TerminalKind,
  TransportAdapter,
} from "./types.ts";

/** 未显式指定连接组时使用的默认组。 */
const DEFAULT_GROUP = "default";

/**
 * DrainCoordinator —— 代次化的服务端排空控制。
 *
 * 职责边界：
 * - 本模块维护连接/请求状态机、接纳边界、截止时间与代次守卫；
 * - handler 执行、分块写出、GOAWAY 与连接关闭全部由适配器异步完成，
 *   适配器 Promise 落定前对应维度的进度永远不算完成。
 */
export class DrainCoordinator {
  private readonly transport: TransportAdapter;
  private readonly execution: ExecutionAdapter;
  private readonly concurrency: number;
  private readonly scheduler: Scheduler;
  private readonly now: () => number;

  /** connectionId.id -> 当前代次连接状态（关闭后保留，用于对账与代次守卫）。 */
  private readonly connections = new Map<string, ConnectionState>();
  /** 接纳时确定的连接组 -> 成员连接 id 集合（连接关闭后仍保留，用于排空期拒绝重注册）。 */
  private readonly groups = new Map<string, Set<string>>();
  /** 已发起组级排空的组 -> 该组绝对截止时间（重复组排空只允许缩短）。 */
  private readonly groupDeadlines = new Map<string, number>();
  private readonly stats: Stats = createStats();

  private connectionGeneration = 0;
  private drainEpoch = 0;
  /** 全局排空标志：仅全局 drain() 置位；组级排空不影响其他组的接纳。 */
  private draining = false;
  private globalDeadlineMs: number | null = null;
  private timer: ReturnType<Scheduler["setTimeout"]> | null = null;

  private readonly connectionWaiters = new WaiterList();
  private readonly executionWaiters = new WaiterList();
  private readonly cleanedWaiters = new WaiterList();

  constructor(options: CoordinatorOptions) {
    this.transport = options.transport;
    this.execution = options.execution;
    this.concurrency = options.concurrency ?? 16;
    this.scheduler = options.scheduler ?? defaultScheduler;
    this.now = options.now ?? (() => Date.now());
  }

  // ---------------------------------------------------------------- 接纳

  /**
   * 接纳一条新连接。
   * @param id 连接逻辑标识。
   * @param group 连接组，接纳时确定且不可变；默认 {@link DEFAULT_GROUP}。
   *   全局排空开始、或该组已发起组级排空后，新连接被原子拒绝。
   */
  acceptConnection(id: string, group: string = DEFAULT_GROUP): AcceptConnectionResult {
    // 同步判定：全局排空或本组排空都会阻止新连接，且与 acceptRequest 共用同一翻转，
    // 调用返回后不可能再有同组新连接/RPC 越过接纳边界。
    if (this.draining || this.groupDeadlines.has(group)) {
      return { ok: false, reason: "draining", drainEpoch: this.drainEpoch };
    }
    if (this.connections.has(id)) {
      return { ok: false, reason: "alreadyExists", drainEpoch: this.drainEpoch };
    }
    this.connectionGeneration += 1;
    const connection: ConnectionId = { id, generation: this.connectionGeneration };
    const state: ConnectionState = {
      connection,
      group,
      status: "active",
      closeKind: "none",
      lastAcceptedSeq: 0,
      requests: new Map(),
      goAwaySent: false,
      goAwayInFlight: false,
      goAwayLastAcceptedSeq: null,
      goAwayDrainEpoch: null,
      closeInFlight: false,
      expired: false,
      deadlineMs: null,
    };
    this.connections.set(id, state);
    let members = this.groups.get(group);
    if (!members) {
      members = new Set();
      this.groups.set(group, members);
    }
    members.add(id);
    this.stats.connectionsTotal += 1;
    return { ok: true, connection };
  }

  /**
   * 在一条已接纳连接内接纳一个 RPC。
   * 全局排空或该连接所属组排空后原子拒绝，并在拒绝结果中带回该连接最后已接纳序号。
   */
  acceptRequest(id: string, handler: RequestHandler): AcceptRequestResult {
    const conn = this.connections.get(id);
    // 同步状态翻转后，draining 检查与 lastAcceptedSeq 读取之间不会插入排空，
    // 因此“是否越过接纳边界”是原子判定。
    if (this.draining || (conn && this.groupDeadlines.has(conn.group))) {
      return {
        ok: false,
        reason: conn ? "draining" : "unknownConnection",
        drainEpoch: this.drainEpoch,
        lastAcceptedSeq: conn ? conn.lastAcceptedSeq : 0,
      };
    }
    if (!conn) {
      return {
        ok: false,
        reason: "unknownConnection",
        drainEpoch: this.drainEpoch,
        lastAcceptedSeq: 0,
      };
    }
    conn.lastAcceptedSeq += 1;
    const seq = conn.lastAcceptedSeq;
    const request: RequestId = { connection: conn.connection, seq };
    let resolveDone!: (kind: TerminalKind) => void;
    const done = new Promise<TerminalKind>((resolve) => {
      resolveDone = resolve;
    });
    const rs: RequestState = {
      request,
      status: "queued",
      terminal: null,
      executionExited: false,
      executionStarted: false,
      responseEnded: false,
      outstandingWrites: 0,
      endPromise: null,
      abort: new AbortController(),
      handler,
      resolveDone,
      done,
      ctx: null,
    };
    conn.requests.set(seq, rs);
    this.stats.requestsAccepted += 1;

    // 已接纳请求通过微任务进入执行队列：排空可以在接纳之后、执行之前发生，
    // 但已接纳（含仍在队列中）的请求仍会继续执行。
    this.scheduler.queueMicrotask(() => this.pump(conn.connection));
    return { ok: true, request, done };
  }

  // ---------------------------------------------------------------- 执行队列

  /** 泵送某连接的请求队列，受每连接并发限制。 */
  private pump(connId: ConnectionId): void {
    const conn = this.liveConnection(connId);
    if (!conn) return; // 旧代次的迟到泵送，直接忽略。
    let running = 0;
    for (const rs of conn.requests.values()) {
      if (rs.status === "running") running += 1;
    }
    for (const rs of conn.requests.values()) {
      if (running >= this.concurrency) break;
      if (rs.status !== "queued") continue;
      // 已被到期取消/强制关闭落定终态的队列请求不再启动。
      if (rs.terminal !== null) continue;
      running += 1;
      this.startExecution(conn, rs);
    }
  }

  private startExecution(conn: ConnectionState, rs: RequestState): void {
    rs.status = "running";
    rs.executionStarted = true;
    this.stats.executionsStarted += 1;

    const ctx: RequestContext = {
      request: rs.request,
      signal: rs.abort.signal,
      write: (chunk: Chunk) => this.writeChunk(rs, chunk),
      end: () => this.endResponse(rs),
    };
    rs.ctx = ctx;

    this.execution
      .run(rs.handler, ctx)
      .then(
        () => this.onExecutionExit(conn, rs, null),
        (err: unknown) => this.onExecutionExit(conn, rs, err),
      );
  }

  private onExecutionExit(conn: ConnectionState, rs: RequestState, err: unknown): void {
    // 代次守卫：旧连接的迟到执行回调不能触碰新代次计数。
    const live = this.liveConnection(rs.request.connection);
    if (live !== conn) {
      this.stats.staleCallbacks += 1;
      return;
    }
    if (rs.executionExited) return;
    rs.executionExited = true;
    this.stats.executionsExited += 1;

    if (err !== null && rs.terminal === null) {
      // handler 抛错：落定 failed 终态（不影响关闭判定——终态即了结）。
      this.setTerminal(conn, rs, "failed");
    }
    this.maybeComplete(conn, rs);
    // 执行槽位释放后重新泵送，让队列中的下一个已接纳请求开始执行。
    this.pump(conn.connection);
    this.afterMutation();
  }

  // ---------------------------------------------------------------- 写出 / 尾块

  private writeChunk(rs: RequestState, chunk: Chunk): Promise<void> {
    const conn = this.liveConnection(rs.request.connection);
    if (!conn || !conn.requests.has(rs.request.seq)) {
      this.stats.staleCallbacks += 1;
      return Promise.reject(new UnknownRequestError(rs.request.seq));
    }
    // 已有终态（强制关闭/取消）后的写出一律拒绝，保证终态之后无状态变更。
    if (rs.terminal !== null) {
      return Promise.reject(
        new InvalidDrainStateError(`request ${rs.request.seq} already terminal: ${rs.terminal}`),
      );
    }
    rs.outstandingWrites += 1;
    const rollback = (): void => {
      const liveConn = this.liveConnection(rs.request.connection);
      if (!liveConn || !liveConn.requests.has(rs.request.seq)) {
        // 旧代次迟到回调：不扣减新代次计数，仅记录守卫命中。
        this.stats.staleCallbacks += 1;
        return;
      }
      liveConn.requests.get(rs.request.seq)!.outstandingWrites -= 1;
    };
    return this.invokeTransport(
      () => this.transport.writeChunk(rs.request, chunk),
      rollback,
      rollback,
    );
  }

  private endResponse(rs: RequestState): Promise<void> {
    const conn = this.liveConnection(rs.request.connection);
    if (!conn || !conn.requests.has(rs.request.seq)) {
      this.stats.staleCallbacks += 1;
      return Promise.reject(new UnknownRequestError(rs.request.seq));
    }
    if (rs.endPromise) return rs.endPromise; // end 幂等。
    if (rs.terminal !== null) {
      return Promise.reject(
        new InvalidDrainStateError(`request ${rs.request.seq} already terminal: ${rs.terminal}`),
      );
    }
    rs.endPromise = this.invokeTransport(
      () => this.transport.endResponse(rs.request),
      () => {
        const liveConn = this.liveConnection(rs.request.connection);
        if (!liveConn || !liveConn.requests.has(rs.request.seq)) {
          this.stats.staleCallbacks += 1;
          return;
        }
        const live = liveConn.requests.get(rs.request.seq)!;
        live.responseEnded = true;
        this.maybeComplete(liveConn, live);
      },
      () => {
        // 尾块写出失败：清除缓存的 endPromise，允许调用方重试 end。
        const liveConn = this.liveConnection(rs.request.connection);
        if (liveConn?.requests.has(rs.request.seq)) {
          liveConn.requests.get(rs.request.seq)!.endPromise = null;
        }
      },
    );
    return rs.endPromise;
  }

  /**
   * 正常完成判定：handler 已退出（返回不等于完成，必须真的退出）且尾块已终结。
   */
  private maybeComplete(conn: ConnectionState, rs: RequestState): void {
    if (rs.terminal === null && rs.executionExited && rs.responseEnded) {
      this.setTerminal(conn, rs, "completed");
    }
  }

  /**
   * 统一的传输适配器调用包装：
   * - 调用前计入在途操作（适配器未退出时不能宣称全部清理）；
   * - 成功与失败分别走独立回调，失败不会被误记为成功落定；
   * - 落定后仅当所属 stats 仍为当前代次时扣减全局在途数，
   *   连接/请求维度的扣减由各自回调内的代次守卫决定；
   * - 拒绝会沿返回的 Promise 继续抛给调用方（ctx.write/end 可捕获），
   *   模块内部 fire-and-forget 调用需自行吞掉拒绝以免产生 unhandledRejection。
   */
  private invokeTransport(
    call: () => Promise<void>,
    onFulfilled: () => void,
    onRejected?: (err: unknown) => void,
  ): Promise<void> {
    this.stats.transportOpsInFlight += 1;
    const owner = this.stats;
    return call().then(
      () => {
        onFulfilled();
        if (owner === this.stats) this.stats.transportOpsInFlight -= 1;
        this.afterMutation();
      },
      (err: unknown) => {
        onRejected?.(err);
        if (owner === this.stats) this.stats.transportOpsInFlight -= 1;
        this.afterMutation();
        throw err;
      },
    );
  }

  /** 模块内部发起、不向调用方传播拒绝的传输操作。 */
  private fireAndForget(promise: Promise<void>): void {
    promise.catch(() => {
      // 适配器拒绝已在 invokeTransport 的 onRejected 中处理状态，这里仅吞掉传播。
    });
  }

  // ---------------------------------------------------------------- 排空

  /**
   * 开始/重复全局排空。
   *
   * 首次调用原子翻转全局接纳边界（新连接与新 RPC 同时停止），并对所有尚未排空的
   * 连接发出 GOAWAY；已经被组级排空覆盖的连接不重复通知，继续绑定原接纳边界与
   * 连接代次。重复调用只允许缩短全局期限；每条连接的生效期限取组期限与全局期限
   * 中的更早者。
   * @param graceMs 宽限毫秒数。
   * @returns 当前所有在期连接中最早的生效绝对截止时间；无在期连接时返回全局期限。
   */
  drain(graceMs: number): number {
    const target = this.now() + Math.max(0, graceMs);
    if (!this.draining) {
      // 原子边界：一次同步翻转同时停止新连接与新 RPC 接纳。
      this.draining = true;
      this.drainEpoch += 1;
      this.globalDeadlineMs = target;
      for (const conn of this.connections.values()) {
        this.applyConnectionDeadline(conn);
        this.sendGoAway(conn);
      }
      // 空闲连接在 GOAWAY 落定后即可优雅关闭。
      for (const conn of this.connections.values()) {
        this.maybeGracefulClose(conn);
      }
    } else if (this.globalDeadlineMs === null || target < this.globalDeadlineMs) {
      // 重复全局排空只能缩短最终期限：缩短后逐连接取更早者并重排定时器。
      this.globalDeadlineMs = target;
      for (const conn of this.connections.values()) {
        this.applyConnectionDeadline(conn);
      }
    }
    this.rescheduleTimer();
    this.afterMutation();
    return this.earliestEffectiveDeadline() ?? this.globalDeadlineMs!;
  }

  /**
   * 按组排空：同步停止该组新连接与新 RPC 的接纳，其他组继续正常接流量。
   *
   * 仅对组成员连接发出 GOAWAY，通知边界为各连接**当前最后已接纳序号**并在首次
   * 通知时冻结；已接纳的排队请求与待写尾块仍按既有生命周期结算。重复组排空只
   * 允许缩短该组期限。后续全局排空覆盖同一连接时，生效期限取两者更早者，且不
   * 会重复发出 GOAWAY。
   * @param group 连接组（与 {@link acceptConnection} 的 group 对应）。
   * @param graceMs 宽限毫秒数。
   */
  drainGroup(group: string, graceMs: number): GroupDrainResult {
    const target = this.now() + Math.max(0, graceMs);
    const previous = this.groupDeadlines.get(group);
    if (previous === undefined) {
      // 原子边界：组标记翻转后，同组新连接与新 RPC 在同一次同步调用后即被拒绝。
      this.drainEpoch += 1;
      this.groupDeadlines.set(group, target);
    } else if (target < previous) {
      // 重复组排空只能缩短期限。
      this.groupDeadlines.set(group, target);
    }

    let touched = 0;
    const members = this.groups.get(group);
    if (members) {
      for (const id of members) {
        const conn = this.connections.get(id);
        if (!conn || conn.status === "closed") continue;
        touched += 1;
        this.applyConnectionDeadline(conn);
        this.sendGoAway(conn);
        this.maybeGracefulClose(conn);
      }
    }
    this.rescheduleTimer();
    this.afterMutation();
    return {
      group,
      drainEpoch: this.drainEpoch,
      deadlineMs: this.groupDeadlines.get(group)!,
      connections: touched,
    };
  }

  /**
   * 计算并写入单连接的生效截止时间：组期限与全局期限取更早者；
   * 只允许缩短，已到期（expired）的连接不再参与调度。
   */
  private applyConnectionDeadline(conn: ConnectionState): void {
    if (conn.expired || conn.status === "closed") return;
    const groupDeadline = this.groupDeadlines.get(conn.group) ?? null;
    const candidates = [groupDeadline, this.globalDeadlineMs].filter(
      (v): v is number => v !== null,
    );
    if (candidates.length === 0) return;
    const target = Math.min(...candidates);
    if (conn.deadlineMs === null || target < conn.deadlineMs) {
      conn.deadlineMs = target;
    }
  }

  /** 当前仍在期（未到期、未关闭）连接中的最早生效期限。 */
  private earliestEffectiveDeadline(): number | null {
    let earliest: number | null = null;
    for (const conn of this.connections.values()) {
      if (conn.expired || conn.status === "closed" || conn.deadlineMs === null) continue;
      if (earliest === null || conn.deadlineMs < earliest) earliest = conn.deadlineMs;
    }
    return earliest;
  }

  /**
   * 统一的截止定时器：始终只调度一个 job，触发时刻为所有在期连接的最早生效期限。
   * 组级与全局期限共存时，到期只过期到达期限的连接，其余连接等待下一次调度。
   */
  private rescheduleTimer(): void {
    if (this.timer !== null) {
      this.scheduler.clearTimeout(this.timer);
      this.timer = null;
    }
    const earliest = this.earliestEffectiveDeadline();
    if (earliest === null) return;
    const ms = Math.max(0, earliest - this.now());
    this.timer = this.scheduler.setTimeout(() => this.onTimer(), ms);
  }

  private onTimer(): void {
    this.timer = null;
    const nowMs = this.now();
    // 可能有多个连接期限相同（同一次组/全局排空），本轮一并过期。
    for (const conn of [...this.connections.values()]) {
      if (conn.expired || conn.status === "closed" || conn.deadlineMs === null) continue;
      if (conn.deadlineMs <= nowMs) {
        this.expireConnection(conn);
      }
    }
    // 剩余在期连接（更晚的组/全局期限）重新调度。
    this.rescheduleTimer();
    this.afterMutation();
  }

  /** 单连接最终期限到期：取消残留执行并请求强制关闭该连接的传输。 */
  private expireConnection(conn: ConnectionState): void {
    // 标记到期：后续任何终态/写出落定都不再触发优雅关闭。
    conn.expired = true;
    conn.deadlineMs = null;
    for (const rs of conn.requests.values()) {
      if (rs.terminal === null) {
        // 队列中与执行中的残留请求统一取消（abort），并请求强制关闭。
        this.setTerminal(conn, rs, "cancelled");
        if (!rs.abort.signal.aborted) rs.abort.abort(new Error("drain deadline exceeded"));
      }
    }
    if (conn.status !== "closed") {
      this.forceClose(conn);
    }
  }

  private sendGoAway(conn: ConnectionState): void {
    if (conn.goAwaySent || conn.goAwayInFlight) return;
    // 首次尝试即冻结接纳边界与排清代次：后续全局排空、适配器失败后的重试
    // （retryGoAway 或后续排空触发）都继续绑定原边界；连接代次由
    // conn.connection 身份本身携带，代次守卫拦截旧代次回调。
    if (conn.goAwayLastAcceptedSeq === null) {
      conn.goAwayLastAcceptedSeq = conn.lastAcceptedSeq;
      conn.goAwayDrainEpoch = this.drainEpoch;
    }
    conn.goAwayInFlight = true;
    this.fireAndForget(
      this.invokeTransport(
        () =>
          this.transport.sendGoAway({
            connection: conn.connection,
            lastAcceptedSeq: conn.goAwayLastAcceptedSeq!,
            drainEpoch: conn.goAwayDrainEpoch!,
          }),
        () => {
          const live = this.liveConnection(conn.connection);
          if (live !== conn) {
            this.stats.staleCallbacks += 1;
            return;
          }
          live.goAwayInFlight = false;
          live.goAwaySent = true;
          this.maybeGracefulClose(live);
        },
        () => {
          // GOAWAY 发送失败：仅复位在途标志；冻结的边界/代次保留，
          // 重试时继续绑定原接纳边界与原排清代次。
          const live = this.liveConnection(conn.connection);
          if (live === conn) live.goAwayInFlight = false;
        },
      ),
    );
  }

  /** 重试发送失败的 GOAWAY（幂等：已成功则无操作；重试继续绑定原接纳边界）。 */
  retryGoAway(id: string): void {
    const conn = this.connections.get(id);
    if (!conn) throw new UnknownConnectionError(id);
    this.sendGoAway(conn);
  }

  // ---------------------------------------------------------------- 关闭

  /**
   * 优雅关闭条件：该连接已被组级或全局排空覆盖（GOAWAY 已发出且不在途）、
   * 所有请求都已进入唯一终态、且没有未完成的写出。
   * handler 返回但尾块未写完时不会关闭。
   */
  private maybeGracefulClose(conn: ConnectionState): void {
    if (!this.isConnectionDraining(conn)) return;
    if (conn.expired) return; // 已到期的连接只允许强制关闭。
    if (conn.status !== "active") return;
    if (!conn.goAwaySent || conn.goAwayInFlight) return;
    for (const rs of conn.requests.values()) {
      if (rs.terminal === null) return;
      if (rs.outstandingWrites > 0) return;
    }
    conn.status = "closing";
    conn.closeKind = "graceful";
    this.fireAndForget(
      this.invokeTransport(
        () => this.transport.close(conn.connection),
        () => this.onCloseFulfilled(conn, "graceful"),
        () => this.onCloseRejected(conn),
      ),
    );
  }

  /** 重试未成功落定的关闭操作（优雅或强制，按当前连接状态选择）。 */
  retryClose(id: string): void {
    const conn = this.connections.get(id);
    if (!conn) throw new UnknownConnectionError(id);
    if (conn.status !== "closing" || conn.closeInFlight) return;
    conn.closeInFlight = true;
    const kind = conn.closeKind === "force" ? "force" : "graceful";
    this.fireAndForget(
      this.invokeTransport(
        () =>
          kind === "force"
            ? this.transport.forceClose(conn.connection)
            : this.transport.close(conn.connection),
        () => this.onCloseFulfilled(conn, kind),
        () => this.onCloseRejected(conn),
      ),
    );
  }

  /** 强制关闭单连接（到期路径与测试/外部强制路径共用）。 */
  forceCloseConnection(id: string): void {
    const conn = this.connections.get(id);
    if (!conn) throw new UnknownConnectionError(id);
    if (conn.status === "closed") return;
    conn.expired = true;
    for (const rs of conn.requests.values()) {
      if (rs.terminal === null) {
        this.setTerminal(conn, rs, "forceClosed");
        if (!rs.abort.signal.aborted) rs.abort.abort(new Error("connection force closed"));
      }
    }
    this.forceClose(conn);
    this.afterMutation();
  }

  private forceClose(conn: ConnectionState): void {
    if (conn.status === "closed" || conn.closeInFlight) {
      if (conn.status === "active") conn.status = "closing";
      return;
    }
    conn.status = "closing";
    conn.closeKind = "force";
    conn.closeInFlight = true;
    this.fireAndForget(
      this.invokeTransport(
        () => this.transport.forceClose(conn.connection),
        () => this.onCloseFulfilled(conn, "force"),
        () => this.onCloseRejected(conn),
      ),
    );
  }

  private onCloseFulfilled(conn: ConnectionState, kind: "graceful" | "force"): void {
    const live = this.liveConnection(conn.connection);
    if (live !== conn) {
      // 旧连接迟到的关闭回调不能扣减新代次计数。
      this.stats.staleCallbacks += 1;
      return;
    }
    if (live.status === "closed") return;
    live.status = "closed";
    live.closeKind = kind;
    live.closeInFlight = false;
    this.stats.connectionsClosed += 1;
  }

  private onCloseRejected(conn: ConnectionState): void {
    const live = this.liveConnection(conn.connection);
    if (live !== conn) {
      this.stats.staleCallbacks += 1;
      return;
    }
    // 关闭失败：连接保持 closing、未计入 connectionsClosed，等待 retryClose。
    live.closeInFlight = false;
  }

  // ---------------------------------------------------------------- 终态

  /**
   * 落定请求的唯一终态。重复调用被忽略，保证每个请求只保留一个终态。
   * 若强制关闭在 handler 退出前先落定，后续 handler 退出不会覆盖终态。
   */
  private setTerminal(conn: ConnectionState, rs: RequestState, kind: TerminalKind): void {
    if (rs.terminal !== null) return;
    rs.terminal = kind;
    rs.status = kind;
    this.stats.requestsTerminal += 1;
    this.stats.terminals[kind] += 1;
    if (!rs.executionStarted) {
      // 队列中即被取消/强制关闭的请求：执行不会再启动，直接计为已退出，
      // 否则执行清理维度会永远无法完成。
      rs.executionExited = true;
      this.stats.executionsExited += 1;
    }
    rs.resolveDone(kind);
    this.maybeGracefulClose(conn);
    // 终态变化（如队列请求被取消）后重新泵送，推动后续排队请求。
    this.pump(conn.connection);
  }

  // ---------------------------------------------------------------- 查询 / 等待

  /** 排空进度快照：连接关闭与后台执行清理分别反映。 */
  getStatus(): DrainStatus {
    let executionsPending = 0;
    for (const conn of this.connections.values()) {
      for (const rs of conn.requests.values()) {
        if (!rs.executionExited) executionsPending += 1;
      }
    }
    const allConnectionsClosed =
      this.stats.connectionsTotal > 0 &&
      this.stats.connectionsClosed === this.stats.connectionsTotal;
    const fullyCleaned =
      this.anyDrainActive() &&
      allConnectionsClosed &&
      executionsPending === 0 &&
      this.stats.transportOpsInFlight === 0;
    return {
      draining: this.draining,
      drainEpoch: this.drainEpoch,
      deadlineMs: this.globalDeadlineMs,
      drainedGroups: Object.fromEntries(this.groupDeadlines),
      connectionsTotal: this.stats.connectionsTotal,
      connectionsClosed: this.stats.connectionsClosed,
      allConnectionsClosed,
      requestsAccepted: this.stats.requestsAccepted,
      requestsTerminal: this.stats.requestsTerminal,
      executionsStarted: this.stats.executionsStarted,
      executionsExited: this.stats.executionsExited,
      executionsPending,
      fullyCleaned,
      staleCallbacks: this.stats.staleCallbacks,
      transportOpsInFlight: this.stats.transportOpsInFlight,
      terminals: { ...this.stats.terminals },
    };
  }

  getConnectionInfo(id: string): ConnectionInfo {
    const conn = this.connections.get(id);
    if (!conn) throw new UnknownConnectionError(id);
    let queued = 0;
    let running = 0;
    let outstandingWrites = 0;
    for (const rs of conn.requests.values()) {
      if (rs.status === "queued") queued += 1;
      if (rs.status === "running") running += 1;
      outstandingWrites += rs.outstandingWrites;
    }
    return {
      connection: conn.connection,
      group: conn.group,
      status: conn.status,
      lastAcceptedSeq: conn.lastAcceptedSeq,
      queued,
      running,
      outstandingWrites,
      goAwaySent: conn.goAwaySent,
      closeKind: conn.closeKind,
    };
  }

  getRequestInfo(id: string, seq: number): RequestInfo {
    const conn = this.connections.get(id);
    if (!conn) throw new UnknownConnectionError(id);
    const rs = conn.requests.get(seq);
    if (!rs) throw new UnknownRequestError(seq);
    return {
      request: rs.request,
      status: rs.status,
      terminal: rs.terminal,
      responseEnded: rs.responseEnded,
      outstandingWrites: rs.outstandingWrites,
    };
  }

  /** 等待所有连接关闭（适配器 close/forceClose 全部落定）。 */
  waitUntilConnectionsClosed(): Promise<void> {
    return this.connectionWaiters.add(
      () =>
        this.stats.connectionsTotal > 0 &&
        this.stats.connectionsClosed === this.stats.connectionsTotal,
    );
  }

  /** 等待后台执行全部退出（含队列中被取消的请求）。 */
  waitUntilExecutionsSettled(): Promise<void> {
    return this.executionWaiters.add(() => this.countPendingExecutions() === 0);
  }

  /** 等待全部清理完成（连接关闭 + 执行退出 + 无在途适配器操作）。 */
  waitUntilFullyCleaned(): Promise<void> {
    return this.cleanedWaiters.add(() => this.isFullyCleaned());
  }

  // ---------------------------------------------------------------- 重置（新代次复用）

  /**
   * 结束当前排清代次并恢复接纳：中止所有残留执行、丢弃当前连接表与统计，
   * 代次整体前进。用于进程/监听器复用；迟到的旧回调将由代次守卫拦下。
   */
  reset(): void {
    if (this.timer !== null) {
      this.scheduler.clearTimeout(this.timer);
      this.timer = null;
    }
    // 先离开排空态，避免落终态时经 maybeGracefulClose 触发新的关闭操作。
    this.draining = false;
    for (const conn of this.connections.values()) {
      for (const rs of conn.requests.values()) {
        if (rs.terminal === null) {
          this.setTerminal(conn, rs, "cancelled");
        }
        if (!rs.abort.signal.aborted) rs.abort.abort(new Error("coordinator reset"));
      }
    }
    this.connections.clear();
    this.groups.clear();
    this.groupDeadlines.clear();
    this.draining = false;
    this.globalDeadlineMs = null;
    this.drainEpoch += 1;
    Object.assign(this.stats, createStats());
    this.afterMutation();
  }

  // ---------------------------------------------------------------- 内部工具

  /** 该连接是否已被任何一级排空（组级或全局）覆盖。 */
  private isConnectionDraining(conn: ConnectionState): boolean {
    return this.draining || this.groupDeadlines.has(conn.group);
  }

  /** 是否存在任一活跃排空（全局或至少一个组）。 */
  private anyDrainActive(): boolean {
    return this.draining || this.groupDeadlines.size > 0;
  }

  private liveConnection(id: ConnectionId): ConnectionState | null {
    const conn = this.connections.get(id.id);
    if (!conn) return null;
    return conn.connection.generation === id.generation ? conn : null;
  }

  private countPendingExecutions(): number {
    let pending = 0;
    for (const conn of this.connections.values()) {
      for (const rs of conn.requests.values()) {
        if (!rs.executionExited) pending += 1;
      }
    }
    return pending;
  }

  private isFullyCleaned(): boolean {
    return (
      this.anyDrainActive() &&
      this.stats.connectionsTotal > 0 &&
      this.stats.connectionsClosed === this.stats.connectionsTotal &&
      this.countPendingExecutions() === 0 &&
      this.stats.transportOpsInFlight === 0
    );
  }

  /** 任何状态变更后重新评估三类等待者。 */
  private afterMutation(): void {
    this.connectionWaiters.reevaluate();
    this.executionWaiters.reevaluate();
    this.cleanedWaiters.reevaluate();
    // 自然完成（宽限期内全部优雅关闭且无在途操作）后撤销截止定时器；
    // 记录的全局/组期限保留用于对账，不再驱动任何动作。
    if (this.isFullyCleaned() && this.timer !== null) {
      this.scheduler.clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
