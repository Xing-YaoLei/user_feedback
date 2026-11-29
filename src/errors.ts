/**
 * 双门屏障模块的全部错误类型。
 *
 * 错误分类：
 * - 参数 / 名册类：UnknownParticipantError、SessionMismatchError、InvalidRosterChangeError
 * - 轮次状态类：InvalidRoundStateError
 * - 凭证 / 代次类：StaleCredentialError、BrokenRoundError
 */

export class BarrierError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** 参与者不在当前冻结名册中（加入申请只影响后继轮）。 */
export class UnknownParticipantError extends BarrierError {}

/** 到达者携带的会话代次与名册冻结的 sessionId 不一致。 */
export class SessionMismatchError extends BarrierError {}

/** 名册调整申请本身非法（如对不在名册者申请离开、重复加入冲突等）。 */
export class InvalidRosterChangeError extends BarrierError {}

/** 在不允许的轮次状态上调用操作（如对未破坏的轮调用 reset）。 */
export class InvalidRoundStateError extends BarrierError {}

/**
 * 凭证或会话已过时：
 * - 凭证不属于当前轮 / 已被破坏轮作废；
 * - 会话已被 invalidateSession 失效；
 * - 目标轮已终结且该轮没有可重放的终态结果。
 */
export class StaleCredentialError extends BarrierError {}

/**
 * 轮次已破坏。进入门开放前到达者拿不到凭证时抛出；
 * 开放后破坏则已确认进入的事实保留，未完成的退出等待以此错误拒绝。
 */
export class BrokenRoundError extends BarrierError {
  readonly roundId: number;
  readonly reason: string;

  constructor(roundId: number, reason: string) {
    super(`轮次 ${roundId} 已破坏：${reason}`);
    this.roundId = roundId;
    this.reason = reason;
  }
}
