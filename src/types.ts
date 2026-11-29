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
