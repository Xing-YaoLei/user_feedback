/**
 * 对外公开的类型定义。
 */

/** 轮次生命周期状态。 */
export type RoundState =
  /** 进入门关闭，等待全员到达。 */
  | "gathering"
  /** 进入门已开放、退出门未关闭，等待持凭证者全部确认离开。 */
  | "open"
  /** 正常完成：退出门已关闭，后继轮已开启。 */
  | "completed"
  /** 已破坏：等待调用方显式 reset。 */
  | "broken";

/** 破坏原因。 */
export type BreakReason =
  | { kind: "cancelled"; participantId: string }
  | { kind: "session-invalidated"; participantId: string; sessionId: string };

/** 名册条目：参与者与其冻结的会话代次。 */
export interface RosterEntry {
  participantId: string;
  sessionId: string;
}

/**
 * 本轮凭证。进入门开放时为每位参与者签发，
 * 仅在其被签发的那一轮有效，破坏轮 / 后继轮中作为过时凭证处理。
 */
export interface Credential {
  roundId: number;
  participantId: string;
  sessionId: string;
  /** 防伪造令牌，由屏障内部生成。 */
  token: string;
}

/** arrive 的终态结果（同轮同会话重复到达共享同一结果，不会重复计数）。 */
export interface ArriveOutcome {
  roundId: number;
  participantId: string;
  /** 本次调用是否为首次到达；重复到达为 false。 */
  accepted: boolean;
  /** 进入门开放后签发的凭证；轮次在开放前被破坏则为 null。 */
  credential: Credential | null;
  /** 该结果来自先前调用的重放（重复到达）。 */
  duplicate: boolean;
}

/** depart 的终态结果（同轮同会话重复离开共享同一结果，不会重复计数）。 */
export interface DepartOutcome {
  roundId: number;
  participantId: string;
  /** 本次调用是否为首次确认离开。 */
  accepted: boolean;
  /** 该结果来自先前调用的重放（重复离开）。 */
  duplicate: boolean;
}

/** 轮次快照（通过 barrier.info() / currentRound() 获取）。 */
export interface RoundInfo {
  roundId: number;
  state: RoundState;
  /** 本轮冻结的名册。 */
  participants: RosterEntry[];
  /** 已确认进入（到达且拿到凭证）的参与者。 */
  arrived: string[];
  /** 已确认离开的参与者。 */
  departed: string[];
  /** 破坏原因，仅 broken 状态存在。 */
  breakReason: BreakReason | null;
}

/** 屏障事件回调集合，全部可选；回调允许同步发起后继操作。 */
export interface BarrierCallbacks {
  /** 新一轮开启（初始轮与每次轮次切换 / reset 后触发）。 */
  onRoundStart?(info: RoundInfo): void;
  /** 进入门开放：全员到达，本轮凭证已签发。 */
  onEntryGateOpen?(info: RoundInfo, credentials: Credential[]): void;
  /** 轮次被破坏（进入门开放前或退出阶段）。 */
  onRoundBroken?(info: RoundInfo, reason: BreakReason): void;
  /** 退出门关闭、轮次正常完成（先于后继轮的 onRoundStart）。 */
  onRoundComplete?(info: RoundInfo): void;
}

/** completion() 的终态：退出门关闭后兑现。 */
export interface RoundCompletion {
  roundId: number;
  /** 后继轮轮次号。 */
  nextRoundId: number;
  info: RoundInfo;
}

/* ------------------------------------------------------------------ */
/* 持久化与恢复（协调器重启）                                            */
/* ------------------------------------------------------------------ */

/**
 * 已结算等待的拒绝终态（可序列化）。
 * 破坏轮上的到达 / 离开拒绝在恢复后按原错误类型重放。
 */
export interface PersistedRejection {
  /** 错误构造器名（如 BrokenRoundError、StaleCredentialError）。 */
  name: string;
  message: string;
  /** BrokenRoundError 携带的轮次号。 */
  roundId?: number;
}

/** 已记录到达的持久化形态（含等待中与已结算两种情况）。 */
export interface PersistedArrival {
  participantId: string;
  sessionId: string;
  /** 是否已结算；gathering 阶段写入快照后崩溃时可能为 false。 */
  settled: boolean;
  /** 已结算的成功终态（含签发凭证），未结算或被拒绝时为 null。 */
  outcome: ArriveOutcome | null;
  rejection: PersistedRejection | null;
}

/** 已记录离开的持久化形态。 */
export interface PersistedDeparture {
  participantId: string;
  settled: boolean;
  /** 已结算的成功终态，未结算或被拒绝时为 null。 */
  outcome: DepartOutcome | null;
  rejection: PersistedRejection | null;
}

/** 单个历史轮账本的持久化形态。 */
export interface PersistedRound {
  roundId: number;
  state: RoundState;
  /** 本轮冻结名册：participantId -> 会话代次。 */
  roster: RosterEntry[];
  arrivals: PersistedArrival[];
  departures: PersistedDeparture[];
  /** 已签发凭证令牌 -> 绑定的 participantId。 */
  tokens: Array<{ token: string; participantId: string }>;
  breakReason: BreakReason | null;
}

/**
 * 协调器的完整可恢复快照。
 * 覆盖：冻结名册、已记录的到达与离开、签发凭证、失效会话、终态结果、
 * 以及待生效的名册变更。
 */
export interface PersistedBarrierState {
  /** 快照格式版本，便于未来演进。 */
  version: 1;
  currentId: number;
  /** 当前生效名册（下一轮冻结来源，不含待应用调整）。 */
  roster: RosterEntry[];
  /** 待生效加入：participantId -> 会话代次。 */
  pendingJoins: RosterEntry[];
  /** 待生效退出的 participantId 列表。 */
  pendingLeaves: string[];
  /** 已失效会话代次。 */
  invalidSessions: string[];
  /** 全部历史轮账本（含当前轮），按轮次号升序。 */
  rounds: PersistedRound[];
}

/**
 * 调用方提供的同步存储。
 *
 * 屏障在每次同步状态迁移事务结束后整体覆写一次快照（崩溃原子性由调用方保证，
 * 例如 JSON 文件适配器采用临时文件 + rename）。所有方法均为同步：
 * 持久化与状态迁移处于同一事务语义内，await 期间的交错状态不会被半写入。
 */
export interface BarrierStorage {
  /** 读取最近一次快照；从未持久化时返回 null。 */
  load(): PersistedBarrierState | null;
  /** 整体覆写快照。 */
  save(state: PersistedBarrierState): void;
}
