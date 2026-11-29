import {
  BrokenRoundError,
  InvalidRosterChangeError,
  InvalidRoundStateError,
  SessionMismatchError,
  StaleCredentialError,
  UnknownParticipantError,
} from "./errors.ts";
import type {
  ArriveOutcome,
  BarrierCallbacks,
  BarrierStorage,
  BreakReason,
  Credential,
  DepartOutcome,
  PersistedArrival,
  PersistedBarrierState,
  PersistedDeparture,
  PersistedRejection,
  PersistedRound,
  RosterEntry,
  RoundCompletion,
  RoundInfo,
  RoundState,
} from "./types.ts";

/* ------------------------------------------------------------------ */
/* 内部账本类型                                                         */
/* ------------------------------------------------------------------ */

interface ArriveRecord {
  /** 终态结果 Promise；首次调用与重复调用共享同一个。 */
  promise: Promise<ArriveOutcome>;
  resolve: (outcome: ArriveOutcome) => void;
  reject: (error: Error) => void;
  /** 到达时携带的会话代次。 */
  sessionId: string;
  /** 是否已结算（开放或破坏）。 */
  settled: boolean;
  /** 结算后的终态结果，结算后到达直接重放。 */
  outcome: ArriveOutcome | null;
  /** 结算后的拒绝终态（轮次破坏），用于持久化与重放。 */
  rejection: Error | null;
}

interface DepartRecord {
  promise: Promise<DepartOutcome>;
  resolve: (outcome: DepartOutcome) => void;
  reject: (error: Error) => void;
  settled: boolean;
  /** 结算后的终态结果（含拒绝错误的重放）。 */
  outcome: DepartOutcome | null;
  rejection: Error | null;
}

interface RoundLedger {
  roundId: number;
  state: RoundState;
  /** 本轮冻结名册：participantId -> 会话代次。 */
  roster: Map<string, string>;
  /** 到达账本：participantId -> 记录（同轮同会话去重的依据）。 */
  arrivals: Map<string, ArriveRecord>;
  /** 离开账本。 */
  departures: Map<string, DepartRecord>;
  /** 退出门关闭（轮次完成）的等待者：服务在此等待，破坏时被拒绝。 */
  completion: {
    promise: Promise<RoundCompletion>;
    resolve: (c: RoundCompletion) => void;
    reject: (e: Error) => void;
  } | null;
  /** 已签发凭证 token -> participantId，用于校验凭证真伪。 */
  tokens: Map<string, string>;
  breakReason: BreakReason | null;
}

/* ------------------------------------------------------------------ */
/* 工具函数                                                             */
/* ------------------------------------------------------------------ */

function describeReason(reason: BreakReason): string {
  switch (reason.kind) {
    case "cancelled":
      return `参与者 ${reason.participantId} 在进入门开放前取消`;
    case "session-invalidated":
      return `参与者 ${reason.participantId} 的会话 ${reason.sessionId} 失效`;
  }
}

function deferredArrive(sessionId: string): ArriveRecord {
  let resolve!: (outcome: ArriveOutcome) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<ArriveOutcome>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject, sessionId, settled: false, outcome: null, rejection: null };
}

function deferredDepart(): DepartRecord {
  let resolve!: (outcome: DepartOutcome) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<DepartOutcome>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject, settled: false, outcome: null, rejection: null };
}

function deferredCompletion(): NonNullable<RoundLedger["completion"]> {
  let resolve!: (c: RoundCompletion) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<RoundCompletion>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 生成不可猜测的凭证令牌。 */
function newToken(roundId: number, participantId: string): string {
  const random =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `r${roundId}.${participantId}.${random}`;
}

/** 将拒绝终态序列化为可持久化形态。 */
function persistRejection(error: Error): PersistedRejection {
  const persisted: PersistedRejection = { name: error.name, message: error.message };
  if (error instanceof BrokenRoundError) {
    persisted.roundId = error.roundId;
  }
  return persisted;
}

/** 按持久化的错误名重建拒绝终态；未知类型回退为 StaleCredentialError。 */
function restoreRejection(persisted: PersistedRejection): Error {
  switch (persisted.name) {
    case "BrokenRoundError":
      return new BrokenRoundError(persisted.roundId ?? 0, persisted.message);
    case "StaleCredentialError":
      return new StaleCredentialError(persisted.message);
    case "SessionMismatchError":
      return new SessionMismatchError(persisted.message);
    case "UnknownParticipantError":
      return new UnknownParticipantError(persisted.message);
    case "InvalidRoundStateError":
      return new InvalidRoundStateError(persisted.message);
    default:
      return new StaleCredentialError(persisted.message);
  }
}

/* ------------------------------------------------------------------ */
/* DoubleGateBarrier                                                    */
/* ------------------------------------------------------------------ */

/**
 * 双门屏障协调器。
 *
 * 不变量：
 * 1. 每轮开启时冻结参与者名册及会话代次；加入 / 正常退出申请只进入待应用队列，
 *    仅在后继轮开启时生效。
 * 2. gathering：进入门关闭。全员到达才开放进入门，为每人签发本轮凭证。
 * 3. open：退出门未关闭。所有持凭证者确认离开后才关闭退出门并开启下一轮；
 *    任何参与者都不能自行越过退出门。
 * 4. 同轮同会话的重复到达 / 离开共享原终态结果，绝不重复计数。
 * 5. 开放前取消或会话失效 -> 当前轮破坏，全部等待以 BrokenRoundError 结束；
 *    开放后失效 -> 已确认进入的事实保留，未完成的退出等待被破坏，
 *    轮停在 broken，必须由调用方显式 reset 才能以新轮次继续。
 * 6. 破坏轮的终态到达 / 离开重试重放原结果；其余过时凭证 / 会话显式报 StaleCredentialError；
 *    迟到的旧轮回调不可能改变新轮（所有写操作都校验轮指针与令牌）。
 * 7. 所有状态迁移在同步事务内完成，事件回调内同步发起后继操作依然一致。
 */
export class DoubleGateBarrier {
  private readonly callbacks: BarrierCallbacks;
  /** roundId -> 账本，保留全部历史轮以支持终态重放与过时凭证判定。 */
  private readonly ledgers = new Map<number, RoundLedger>();
  private currentId: number;
  /** 当前名册（下一轮冻结的来源）。 */
  private roster: Map<string, string>;
  /** 待应用的名册调整，后继轮开启时一次性消费。 */
  private pendingJoins = new Map<string, string>();
  private pendingLeaves = new Set<string>();
  /** 已失效会话，阻止旧代次重新进入后继轮。 */
  private readonly invalidSessions = new Set<string>();
  /** 调用方存储；缺省时实例仅在内存中运行（与基线行为一致）。 */
  private readonly storage: BarrierStorage | null;

  constructor(
    initialRoster: readonly RosterEntry[],
    callbacks: BarrierCallbacks = {},
    storage: BarrierStorage | null = null,
  ) {
    this.callbacks = callbacks;
    this.storage = storage;
    this.roster = new Map(initialRoster.map((e) => [e.participantId, e.sessionId]));
    this.currentId = 0;
    const first = this.advanceRound();
    this.persist();
    this.callbacks.onRoundStart?.(first);
  }

  /* ---------------------------------------------------------------- */
  /* 对外 API：重启恢复                                                  */
  /* ---------------------------------------------------------------- */

  /**
   * 从调用方存储恢复协调器。
   *
   * 存储中存在快照时：重建冻结名册、已记录的到达 / 离开、签发凭证、失效会话、
   * 终态结果与待生效名册变更。恢复过程不重放历史事件回调（回调副作用在崩溃前
   * 已对外发生），但 arrive / depart / completion 的终态结果与凭证均可重放，
   * 当前轮有效凭证可继续使用。
   *
   * 存储为空时：与直接构造等价，以 initialRoster 开启首轮并写入快照。
   */
  static restore(
    storage: BarrierStorage,
    initialRoster: readonly RosterEntry[] = [],
    callbacks: BarrierCallbacks = {},
  ): DoubleGateBarrier {
    const snapshot = storage.load();
    if (snapshot === null) {
      return new DoubleGateBarrier(initialRoster, callbacks, storage);
    }
    validateSnapshot(snapshot);

    // 绕过构造函数的首轮初始化，逐字段重建内部状态。
    const barrier = Object.create(DoubleGateBarrier.prototype) as DoubleGateBarrier;
    (barrier as { callbacks: BarrierCallbacks }).callbacks = callbacks;
    (barrier as { storage: BarrierStorage | null }).storage = storage;
    (barrier as { ledgers: Map<number, RoundLedger> }).ledgers = new Map();
    barrier.currentId = snapshot.currentId;
    barrier.roster = new Map(snapshot.roster.map((e) => [e.participantId, e.sessionId]));
    barrier.pendingJoins = new Map(
      snapshot.pendingJoins.map((e) => [e.participantId, e.sessionId]),
    );
    barrier.pendingLeaves = new Set(snapshot.pendingLeaves);
    (barrier as { invalidSessions: Set<string> }).invalidSessions = new Set(
      snapshot.invalidSessions,
    );

    for (const round of snapshot.rounds) {
      barrier.ledgers.set(round.roundId, barrier.restoreLedger(round));
    }
    if (!barrier.ledgers.has(barrier.currentId)) {
      throw new InvalidRoundStateError(
        `持久化快照缺少当前轮 ${barrier.currentId} 的账本，无法恢复`,
      );
    }
    return barrier;
  }

  /** 导出当前完整快照（调用方可自行备份 / 审计；正常运行时存储由屏障自动写入）。 */
  exportState(): PersistedBarrierState {
    return this.snapshotState();
  }

  /* ---------------------------------------------------------------- */
  /* 对外 API：到达 / 离开                                              */
  /* ---------------------------------------------------------------- */

  /**
   * 参与者到达。
   * @param targetRoundId 可选，显式指定目标轮；缺省为当前轮。
   * @returns 终态结果：进入门开放时兑现凭证，破坏时以 BrokenRoundError 拒绝。
   *          同轮同会话重复调用共享同一个 Promise（原结果重放，不重复计数）。
   */
  arrive(
    participantId: string,
    sessionId: string,
    targetRoundId?: number,
  ): Promise<ArriveOutcome> {
    try {
      const ledger = this.resolveArriveLedger(participantId, sessionId, targetRoundId);
      return this.arriveIn(ledger, participantId, sessionId);
    } catch (error) {
      // 统一以 rejected promise 表达校验失败，调用方只需 await/catch。
      return Promise.reject(error);
    }
  }

  /**
   * 持凭证确认离开。
   * @param targetRoundId 可选，显式指定目标轮；缺省为当前轮。
   * @returns 终态结果：退出门关闭（轮完成）或轮破坏时结算。
   *          重复离开共享同一个 Promise；过时凭证显式拒绝。
   */
  depart(
    credential: Credential,
    targetRoundId?: number,
  ): Promise<DepartOutcome> {
    if (
      credential === null ||
      typeof credential !== "object" ||
      typeof credential.roundId !== "number" ||
      typeof credential.participantId !== "string" ||
      typeof credential.sessionId !== "string" ||
      typeof credential.token !== "string"
    ) {
      return Promise.reject(new StaleCredentialError("非法凭证对象"));
    }

    const ledger = this.ledgers.get(credential.roundId);
    if (ledger === undefined || !ledger.tokens.has(credential.token)) {
      return Promise.reject(
        new StaleCredentialError(
          `凭证令牌不属于轮次 ${credential.roundId}（伪造或已作废）`,
        ),
      );
    }
    // 令牌真实存在：令牌绑定的参与者必须与凭证自报身份一致。
    const bound = ledger.tokens.get(credential.token);
    if (bound !== credential.participantId) {
      return Promise.reject(new StaleCredentialError("凭证与参与者身份不匹配"));
    }

    // 历史轮：只允许重放该轮已存在的离开终态；没有记录则凭证已过时。
    if (ledger.roundId !== this.currentId) {
      const existing = ledger.departures.get(credential.participantId);
      if (existing !== undefined) {
        if (existing.outcome !== null) {
          return existing.promise.then((outcome) => ({ ...outcome, duplicate: true }));
        }
        return existing.promise; // 已拒绝（轮次破坏）：重放原拒绝结果
      }
      return Promise.reject(
        new StaleCredentialError(
          `轮次 ${credential.roundId} 已终结，凭证在后继轮中失效`,
        ),
      );
    }

    const frozenSession = ledger.roster.get(credential.participantId);
    if (frozenSession === undefined) {
      return Promise.reject(
        new UnknownParticipantError(
          `参与者 ${credential.participantId} 不在轮次 ${ledger.roundId} 的冻结名册中`,
        ),
      );
    }
    if (frozenSession !== credential.sessionId) {
      return Promise.reject(
        new SessionMismatchError(
          `会话代次不匹配：凭证 ${credential.sessionId}，名册冻结 ${frozenSession}`,
        ),
      );
    }

    // 当前轮
    const existing = ledger.departures.get(credential.participantId);
    if (existing !== undefined) {
      // 同轮重复离开：共享原终态、不重复计数。
      if (!existing.settled) {
        return existing.promise;
      }
      if (existing.outcome !== null) {
        return existing.promise.then((outcome) => ({ ...outcome, duplicate: true }));
      }
      return existing.promise; // 已拒绝（轮次破坏）：重放原拒绝结果
    }
    const record = deferredDepart();
    ledger.departures.set(credential.participantId, record);

    if (ledger.state === "broken") {
      this.settleDepartureBroken(ledger, record);
    } else if (ledger.state !== "open") {
      // gathering 阶段不允许离开：进入门尚未开放，凭证本就无从获得。
      record.rejection = new StaleCredentialError(
        `轮次 ${ledger.roundId} 进入门尚未开放，不能确认离开`,
      );
      record.settled = true;
      record.reject(record.rejection);
    } else {
      record.resolve({
        roundId: ledger.roundId,
        participantId: credential.participantId,
        accepted: true,
        duplicate: false,
      });
      record.settled = true;
      record.outcome = {
        roundId: ledger.roundId,
        participantId: credential.participantId,
        accepted: true,
        duplicate: false,
      };
      if (ledger.departures.size === ledger.roster.size) {
        this.completeRound(ledger);
      }
    }
    this.persist();
    return record.promise;
  }

  /* ---------------------------------------------------------------- */
  /* 对外 API：退出门等待                                                */
  /* ---------------------------------------------------------------- */

  /**
   * 等待当前轮退出门关闭（轮次正常完成）。
   * 这是服务端“本轮处理完才能进入下一轮”的同步点：
   * - 轮次正常完成时兑现，给出完成轮快照与后继轮号；
   * - 轮次在等待期间被破坏时以 BrokenRoundError 拒绝（退出等待被破坏，
   *   退出门不会关闭，任何服务都越不过去）；
   * - 重复调用共享同一个承诺；对已完成 / 已破坏的轮次调用返回其终态。
   */
  completion(roundId?: number): Promise<RoundCompletion> {
    const ledger =
      roundId === undefined
        ? this.ledgers.get(this.currentId)!
        : this.ledgers.get(roundId);
    if (ledger === undefined) {
      return Promise.reject(
        new InvalidRoundStateError(`轮次 ${roundId} 不存在`),
      );
    }
    if (ledger.completion === null) {
      ledger.completion = deferredCompletion();
      // 已终结轮补登记时立即兑现 / 拒绝其终态。
      if (ledger.state === "completed") {
        const next = this.ledgers.get(ledger.roundId + 1);
        ledger.completion.resolve({
          roundId: ledger.roundId,
          nextRoundId: next?.roundId ?? ledger.roundId + 1,
          info: this.snapshot(ledger),
        });
      } else if (ledger.state === "broken") {
        ledger.completion.reject(
          new BrokenRoundError(
            ledger.roundId,
            `${describeReason(ledger.breakReason!)}；退出门未关闭`,
          ),
        );
      }
    }
    return ledger.completion.promise;
  }

  /* ---------------------------------------------------------------- */
  /* 对外 API：名册调整（只影响后继轮）                                  */
  /* ---------------------------------------------------------------- */

  /** 申请加入：后继轮冻结名册时生效。重复申请以最新会话代次为准。 */
  requestJoin(participantId: string, sessionId: string): void {
    if (typeof participantId !== "string" || participantId.length === 0) {
      throw new InvalidRosterChangeError("participantId 必须是非空字符串");
    }
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new InvalidRosterChangeError("sessionId 必须是非空字符串");
    }
    if (this.pendingLeaves.has(participantId)) {
      throw new InvalidRosterChangeError(
        `参与者 ${participantId} 已申请退出，不能同时申请加入`,
      );
    }
    this.pendingJoins.set(participantId, sessionId);
    this.persist();
  }

  /** 申请正常退出：后继轮起从名册移除；当前轮不受影响。 */
  requestLeave(participantId: string): void {
    if (this.pendingJoins.has(participantId)) {
      // 尚未生效的加入直接撤回。
      this.pendingJoins.delete(participantId);
      this.persist();
      return;
    }
    if (!this.roster.has(participantId)) {
      throw new InvalidRosterChangeError(
        `参与者 ${participantId} 不在名册中，无需申请退出`,
      );
    }
    this.pendingLeaves.add(participantId);
    this.persist();
  }

  /* ---------------------------------------------------------------- */
  /* 对外 API：破坏与重置                                               */
  /* ---------------------------------------------------------------- */

  /**
   * 参与者在当前轮主动取消。
   * 进入门开放前：破坏当前轮，结束全部到达等待。
   * 进入门开放后：保留已确认进入事实，破坏尚未完成的退出等待，轮停在 broken。
   */
  cancel(participantId: string): void {
    const ledger = this.ledgers.get(this.currentId)!;
    if (ledger.state === "completed" || ledger.state === "broken") {
      throw new InvalidRoundStateError(
        `轮次 ${ledger.roundId} 已处于 ${ledger.state} 状态，无法取消`,
      );
    }
    if (!ledger.roster.has(participantId)) {
      throw new UnknownParticipantError(
        `参与者 ${participantId} 不在轮次 ${ledger.roundId} 的冻结名册中`,
      );
    }
    this.breakRound(ledger, { kind: "cancelled", participantId });
    this.persist();
  }

  /**
   * 宣告某个会话代次失效。
   * - 失效会话若参与当前轮：立即破坏当前轮（开放前破坏到达等待，开放后破坏退出等待）。
   * - 无论是否在当前轮，该 sessionId 永久失效：后继轮中持旧代次到达将被拒绝，
   *   直到调用方通过 requestJoin / 重新注册刷新会话。
   */
  invalidateSession(participantId: string, sessionId: string): void {
    this.invalidSessions.add(sessionId);
    const ledger = this.ledgers.get(this.currentId)!;
    if (ledger.state === "gathering" || ledger.state === "open") {
      if (
        ledger.roster.get(participantId) === sessionId ||
        ledger.arrivals.get(participantId)?.sessionId === sessionId
      ) {
        this.breakRound(ledger, {
          kind: "session-invalidated",
          participantId,
          sessionId,
        });
      }
    }
    this.persist();
  }

  /**
   * 显式重置破坏轮：关闭破坏轮并以新轮次继续。
   * 待应用的加入 / 退出申请在新轮冻结名册时生效。
   * 仅可对 broken 状态的当前轮调用。
   */
  reset(): RoundInfo {
    const ledger = this.ledgers.get(this.currentId)!;
    if (ledger.state !== "broken") {
      throw new InvalidRoundStateError(
        `仅可重置已破坏的轮次，当前轮次 ${ledger.roundId} 状态为 ${ledger.state}`,
      );
    }
    // 显式恢复：解除会话失效标记。旧轮凭证依旧因轮次号 / 令牌校验而过时，
    // 新轮以冻结名册中的会话代次作为全新代次重新开始。
    this.invalidSessions.clear();
    const info = this.advanceRound();
    this.persist();
    this.callbacks.onRoundStart?.(info);
    return info;
  }

  /* ---------------------------------------------------------------- */
  /* 对外 API：观测                                                     */
  /* ---------------------------------------------------------------- */

  /** 当前轮快照。 */
  currentRound(): RoundInfo {
    return this.snapshot(this.ledgers.get(this.currentId)!);
  }

  /** 任意历史轮快照（终态重放与审计用）。 */
  roundInfo(roundId: number): RoundInfo {
    const ledger = this.ledgers.get(roundId);
    if (ledger === undefined) {
      throw new InvalidRoundStateError(`轮次 ${roundId} 不存在`);
    }
    return this.snapshot(ledger);
  }

  /** 当前生效名册（下一轮冻结来源，不含待应用调整）。 */
  currentRoster(): RosterEntry[] {
    return [...this.roster.entries()].map(([participantId, sessionId]) => ({
      participantId,
      sessionId,
    }));
  }

  /* ---------------------------------------------------------------- */
  /* 内部：到达账本解析与处理                                            */
  /* ---------------------------------------------------------------- */

  private resolveArriveLedger(
    participantId: string,
    sessionId: string,
    targetRoundId: number | undefined,
  ): RoundLedger {
    const ledger =
      targetRoundId === undefined
        ? this.ledgers.get(this.currentId)!
        : this.ledgers.get(targetRoundId);
    if (ledger === undefined) {
      throw new InvalidRoundStateError(`轮次 ${targetRoundId} 不存在`);
    }

    // 历史轮（已 completed 或 broken）：仅允许在已有到达记录且会话一致时重放原终态；
    // 任何新的到达请求都属于过时请求，显式拒绝且不可能改变新轮。
    if (ledger.roundId !== this.currentId) {
      const record = ledger.arrivals.get(participantId);
      if (record === undefined || record.sessionId !== sessionId) {
        throw new StaleCredentialError(
          `轮次 ${ledger.roundId} 已终结，过时的到达请求不影响新轮`,
        );
      }
      return ledger;
    }

    // 当前轮：先看名册，再看会话代次。
    const frozenSession = ledger.roster.get(participantId);
    if (frozenSession === undefined) {
      throw new UnknownParticipantError(
        `参与者 ${participantId} 不在轮次 ${ledger.roundId} 的冻结名册中`,
      );
    }
    if (frozenSession !== sessionId) {
      throw new SessionMismatchError(
        `会话代次不匹配：到达携带 ${sessionId}，名册冻结 ${frozenSession}`,
      );
    }
    // 轮次已破坏：破坏轮上的新到达交由 arriveIn 按 BrokenRoundError 处理，
    // 不再以“会话失效”名义拒绝（语义优先级：破坏 > 失效）。
    if (ledger.state !== "broken" && this.invalidSessions.has(sessionId)) {
      throw new StaleCredentialError(`会话 ${sessionId} 已失效，请刷新会话后再到达`);
    }
    return ledger;
  }

  private arriveIn(
    ledger: RoundLedger,
    participantId: string,
    sessionId: string,
  ): Promise<ArriveOutcome> {
    const existing = ledger.arrivals.get(participantId);
    if (existing !== undefined) {
      // 同轮重复到达（解析层已保证会话一致）：共享原终态、不重复计数。
      // 首次调用仍在等待时直接共享同一个 Promise；已结算的成功结果重放时标记 duplicate。
      if (!existing.settled) {
        return existing.promise;
      }
      if (existing.outcome !== null) {
        return existing.promise.then((outcome) => ({ ...outcome, duplicate: true }));
      }
      // 已拒绝（轮次破坏）：重放原拒绝结果。
      return existing.promise;
    }

    const record = deferredArrive(sessionId);
    ledger.arrivals.set(participantId, record);

    if (ledger.state === "broken") {
      // 破坏后迟到的到达：破坏轮不再接受新参与者，显式过时失效。
      ledger.arrivals.delete(participantId);
      return Promise.reject(
        new BrokenRoundError(
          ledger.roundId,
          `${describeReason(ledger.breakReason!)}；破坏后到达无效`,
        ),
      );
    }

    if (ledger.state !== "gathering") {
      // completed 历史轮在解析层已拦截；open 状态理论上全员已到达，防御性处理。
      ledger.arrivals.delete(participantId);
      return Promise.reject(
        new InvalidRoundStateError(
          `轮次 ${ledger.roundId} 进入门已开放，新到达不能计入本轮`,
        ),
      );
    }

    if (ledger.arrivals.size === ledger.roster.size) {
      this.openEntryGate(ledger);
    }
    this.persist();
    return record.promise;
  }

  /* ---------------------------------------------------------------- */
  /* 内部：门控状态迁移                                                  */
  /* ---------------------------------------------------------------- */

  /** 进入门开放：为全员签发凭证并结算全部到达等待。 */
  private openEntryGate(ledger: RoundLedger): void {
    ledger.state = "open";
    const credentials: Credential[] = [];
    for (const [participantId, sessionId] of ledger.roster) {
      const credential: Credential = {
        roundId: ledger.roundId,
        participantId,
        sessionId,
        token: newToken(ledger.roundId, participantId),
      };
      ledger.tokens.set(credential.token, participantId);
      credentials.push(credential);
    }

    for (const [participantId, record] of ledger.arrivals) {
      const credential = credentials.find((c) => c.participantId === participantId)!;
      const outcome: ArriveOutcome = {
        roundId: ledger.roundId,
        participantId,
        accepted: true,
        credential,
        duplicate: false,
      };
      record.settled = true;
      record.outcome = outcome;
      record.resolve(outcome);
    }

    this.callbacks.onEntryGateOpen?.(this.snapshot(ledger), credentials);
  }

  /** 退出门关闭：轮次正常完成并开启下一轮。 */
  private completeRound(ledger: RoundLedger): void {
    ledger.state = "completed";
    const completedInfo = this.snapshot(ledger);
    // 先构造后继轮，保证回调内同步发起的操作落在一致的新轮状态上。
    const nextInfo = this.advanceRound();
    if (ledger.completion !== null) {
      ledger.completion.resolve({
        roundId: ledger.roundId,
        nextRoundId: nextInfo.roundId,
        info: completedInfo,
      });
    }
    this.callbacks.onRoundComplete?.(completedInfo);
    this.callbacks.onRoundStart?.(nextInfo);
  }

  /**
   * 破坏当前轮。
   * gathering：拒绝全部到达等待，没有任何凭证生效。
   * open：已确认进入（已签发凭证）的事实保留；未完成的离开等待全部拒绝，
   *       已结算的离开结果同样保留在账本中可重放。
   */
  private breakRound(ledger: RoundLedger, reason: BreakReason): void {
    ledger.state = "broken";
    ledger.breakReason = reason;
    const message = describeReason(reason);

    for (const record of ledger.arrivals.values()) {
      if (!record.settled) {
        const error = new BrokenRoundError(ledger.roundId, message);
        record.settled = true;
        record.rejection = error;
        record.reject(error);
      }
    }
    for (const record of ledger.departures.values()) {
      if (!record.settled) {
        this.settleDepartureBroken(ledger, record);
      }
    }
    if (ledger.completion !== null) {
      ledger.completion.reject(
        new BrokenRoundError(
          ledger.roundId,
          `${message}；退出等待被破坏，退出门未关闭`,
        ),
      );
    }

    this.callbacks.onRoundBroken?.(this.snapshot(ledger), reason);
  }

  private settleDepartureBroken(
    ledger: RoundLedger,
    record: DepartRecord,
  ): void {
    const error = new BrokenRoundError(
      ledger.roundId,
      `${describeReason(ledger.breakReason!)}；退出等待被破坏，退出门未关闭`,
    );
    record.settled = true;
    record.rejection = error;
    record.reject(error);
  }

  /**
   * 开启下一轮：消费待应用名册调整、冻结新名册与会话代次。
   * 初始构造与 reset / 正常完成共用此路径。
   */
  private advanceRound(): RoundInfo {
    for (const [participantId, sessionId] of this.pendingJoins) {
      this.roster.set(participantId, sessionId);
    }
    this.pendingJoins.clear();
    for (const participantId of this.pendingLeaves) {
      this.roster.delete(participantId);
    }
    this.pendingLeaves.clear();

    const nextId = this.currentId + 1;
    this.currentId = nextId;
    const ledger: RoundLedger = {
      roundId: nextId,
      state: "gathering",
      roster: new Map(this.roster),
      arrivals: new Map(),
      departures: new Map(),
      completion: null,
      tokens: new Map(),
      breakReason: null,
    };
    this.ledgers.set(nextId, ledger);
    return this.snapshot(ledger);
  }

  /* ---------------------------------------------------------------- */
  /* 内部：快照                                                          */
  /* ---------------------------------------------------------------- */

  private snapshot(ledger: RoundLedger): RoundInfo {
    return {
      roundId: ledger.roundId,
      state: ledger.state,
      participants: [...ledger.roster.entries()].map(([participantId, sessionId]) => ({
        participantId,
        sessionId,
      })),
      arrived: [...ledger.arrivals.keys()],
      departed: [...ledger.departures.keys()],
      breakReason: ledger.breakReason,
    };
  }

  /* ---------------------------------------------------------------- */
  /* 内部：持久化与恢复                                                  */
  /* ---------------------------------------------------------------- */

  /** 将完整快照写入调用方存储；无存储时为空操作（纯内存模式）。 */
  private persist(): void {
    this.storage?.save(this.snapshotState());
  }

  private snapshotState(): PersistedBarrierState {
    const rounds: PersistedRound[] = [];
    for (const ledger of this.ledgers.values()) {
      rounds.push(this.snapshotRound(ledger));
    }
    return {
      version: 1,
      currentId: this.currentId,
      roster: this.entriesOf(this.roster),
      pendingJoins: this.entriesOf(this.pendingJoins),
      pendingLeaves: [...this.pendingLeaves],
      invalidSessions: [...this.invalidSessions],
      rounds,
    };
  }

  private entriesOf(map: Map<string, string>): RosterEntry[] {
    return [...map.entries()].map(([participantId, sessionId]) => ({
      participantId,
      sessionId,
    }));
  }

  private snapshotRound(ledger: RoundLedger): PersistedRound {
    const arrivals: PersistedArrival[] = [...ledger.arrivals.entries()].map(
      ([participantId, record]) => ({
        participantId,
        sessionId: record.sessionId,
        settled: record.settled,
        outcome: record.outcome,
        rejection: record.rejection === null ? null : persistRejection(record.rejection),
      }),
    );
    const departures: PersistedDeparture[] = [...ledger.departures.entries()].map(
      ([participantId, record]) => ({
        participantId,
        settled: record.settled,
        outcome: record.outcome,
        rejection: record.rejection === null ? null : persistRejection(record.rejection),
      }),
    );
    return {
      roundId: ledger.roundId,
      state: ledger.state,
      roster: this.entriesOf(ledger.roster),
      arrivals,
      departures,
      tokens: [...ledger.tokens.entries()].map(([token, participantId]) => ({
        token,
        participantId,
      })),
      breakReason: ledger.breakReason,
    };
  }

  /** 由持久化轮账本重建内存账本，并重放全部终态结果。 */
  private restoreLedger(round: PersistedRound): RoundLedger {
    const ledger: RoundLedger = {
      roundId: round.roundId,
      state: round.state,
      roster: new Map(round.roster.map((e) => [e.participantId, e.sessionId])),
      arrivals: new Map(),
      departures: new Map(),
      completion: null,
      tokens: new Map(round.tokens.map((t) => [t.token, t.participantId])),
      breakReason: round.breakReason,
    };

    for (const persisted of round.arrivals) {
      const record = deferredArrive(persisted.sessionId);
      record.settled = persisted.settled;
      record.outcome = persisted.outcome;
      if (persisted.rejection !== null) {
        const error = restoreRejection(persisted.rejection);
        record.rejection = error;
        record.reject(error);
      } else if (persisted.outcome !== null) {
        record.resolve(persisted.outcome);
      }
      // 静默接住恢复时没有调用方持有的拒绝承诺，避免未处理拒绝。
      record.promise.catch(() => {});
      ledger.arrivals.set(persisted.participantId, record);
    }

    for (const persisted of round.departures) {
      const record = deferredDepart();
      record.settled = persisted.settled;
      record.outcome = persisted.outcome;
      if (persisted.rejection !== null) {
        const error = restoreRejection(persisted.rejection);
        record.rejection = error;
        record.reject(error);
      } else if (persisted.outcome !== null) {
        record.resolve(persisted.outcome);
      }
      record.promise.catch(() => {});
      ledger.departures.set(persisted.participantId, record);
    }

    return ledger;
  }
}

/* ------------------------------------------------------------------ */
/* 快照校验：防御损坏 / 不兼容的持久化数据                                */
/* ------------------------------------------------------------------ */

function validateSnapshot(snapshot: PersistedBarrierState): void {
  if (snapshot === null || typeof snapshot !== "object" || snapshot.version !== 1) {
    throw new InvalidRoundStateError("持久化快照缺失或版本不受支持");
  }
  if (
    typeof snapshot.currentId !== "number" ||
    !Array.isArray(snapshot.roster) ||
    !Array.isArray(snapshot.pendingJoins) ||
    !Array.isArray(snapshot.pendingLeaves) ||
    !Array.isArray(snapshot.invalidSessions) ||
    !Array.isArray(snapshot.rounds) ||
    snapshot.rounds.length === 0
  ) {
    throw new InvalidRoundStateError("持久化快照结构不完整，无法恢复");
  }
  const states: readonly RoundState[] = ["gathering", "open", "completed", "broken"];
  for (const round of snapshot.rounds) {
    if (
      typeof round.roundId !== "number" ||
      !states.includes(round.state) ||
      !Array.isArray(round.roster) ||
      !Array.isArray(round.arrivals) ||
      !Array.isArray(round.departures) ||
      !Array.isArray(round.tokens)
    ) {
      throw new InvalidRoundStateError(
        `持久化轮次 ${round.roundId} 账本结构损坏，无法恢复`,
      );
    }
  }
}
