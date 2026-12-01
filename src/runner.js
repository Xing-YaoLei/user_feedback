/**
 * 分批下发运行器（有状态、可重入）。
 *
 * 循环：
 *   1. 基于当前状态调用纯规划器 planBatch；
 *   2. 全部实例已恢复 -> completed；
 *   3. 本批为空且仍有待更新实例 -> 产出卡点报告并返回 stalled（不抛错，
 *      除非 options.throwOnStall）；值班员可调用 applyOperatorAction 后再次 run()；
 *   4. 否则把本批标记为“全体进入更新”，调用 adapter.pushBatch 下发，
 *      用回执更新状态（回执可以只覆盖部分实例），然后回到 1。
 *
 * 适配器接口见 src/adapters/scripted.js 顶部说明；测试用 ScriptedAdapter
 * 以脚本化回执精确覆盖“部分恢复 / 失败 / 迟到回执”等情形。
 */

import { planBatch } from './planner.js';
import { createInitialState, markDispatched, applyReceipts, applyOperatorAction, PHASE } from './state.js';
import { toNormalized } from './spec.js';
import { createSystemClock } from './clock.js';

export class RolloutStalledError extends Error {
  /** @param {StallReport} report */
  constructor(report) {
    super('配置更新分批推进受阻：存在无法按约束择取的实例（详见 report.blockedInstances）');
    this.name = 'RolloutStalledError';
    this.code = 'ROLLOUT_STALLED';
    this.report = report;
  }
}

export class RolloutRunner {
  /**
   * @param {import('./spec.js').RolloutSpec} spec 输入规格（原始或归一化均可）
   * @param {{pushBatch:(batch:string[], ctx:PushContext)=>Promise<import('./state.js').Receipt[]> | import('./state.js').Receipt[]}} adapter
   * @param {RunnerOptions} [options]
   */
  constructor(spec, adapter, options = {}) {
    if (!adapter || typeof adapter.pushBatch !== 'function') {
      throw new TypeError('RolloutRunner 需要 adapter，且 adapter 必须实现 pushBatch(batch, context)');
    }
    this.spec = toNormalized(spec);
    this.adapter = adapter;
    this.clock = options.clock ?? createSystemClock();
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
    this.throwOnStall = options.throwOnStall === true;
    this.maxRounds = Number.isInteger(options.maxRounds) && options.maxRounds > 0 ? options.maxRounds : 1000;
    /** @type {import('./state.js').RolloutState} */
    this.state = options.initialState ? structuredCloneSafe(options.initialState) : createInitialState(this.spec);
    /** @type {RoundRecord[]} */
    this.rounds = [];
    /** @type {RunnerEvent[]} */
    this.events = [];
    /** 单调递增的规划轮次序号（跨多次 run() 连续编号，空规划/终检也占用序号）。 */
    this.roundCursor = 0;
  }

  /**
   * 应用值班员操作（requeue / mark-ready），随后可再次调用 run() 继续。
   * @param {{type:'requeue'|'mark-ready', ids:string[]}} action
   * @returns {import('./state.js').RolloutState}
   */
  applyOperatorAction(action) {
    this.state = applyOperatorAction(this.state, action);
    this.emit('operator', { action });
    return this.state;
  }

  /** @param {string} type @param {Record<string, any>} [payload] */
  emit(type, payload = {}) {
    /** @type {RunnerEvent} */
    const event = { type, at: this.clock.now(), ...payload };
    this.events.push(event);
    if (this.onEvent) this.onEvent(event);
    return event;
  }

  /**
   * 从当前状态驱动整个下发流程，直到全部完成或无法推进。
   * @returns {Promise<RunResult>}
   */
  async run() {
    let guard = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (guard >= this.maxRounds) {
        throw new Error(`RolloutRunner 超过 maxRounds=${this.maxRounds} 仍未收敛，请检查适配器回执`);
      }
      guard += 1;

      const round = this.roundCursor;
      this.roundCursor += 1;
      const plan = planBatch(this.state, this.spec);
      this.emit('plan', { round, plan });

      if (plan.allUpdated) {
        const result = this.buildResult('completed', 'all-updated', plan);
        this.emit('complete', { result: this.publicResult(result) });
        result.events = this.events.map((e) => ({ ...e }));
        return result;
      }

      if (plan.batch.length === 0) {
        const report = this.buildReport(plan);
        this.emit('stall', { round, report });
        const result = this.buildResult('stalled', 'no-batch', plan, report);
        result.events = this.events.map((e) => ({ ...e }));
        if (this.throwOnStall) {
          throw new RolloutStalledError(report);
        }
        return result;
      }

      // “同一批在全体进入更新后……”：先整体迁移到 updating，再下发。
      const batch = [...plan.batch];
      this.state = markDispatched(this.state, batch);
      this.emit('dispatch', { round, batch });

      /** @type {import('./state.js').Receipt[]} */
      let receipts;
      try {
        receipts = await this.adapter.pushBatch(batch, {
          round,
          state: this.state,
          clock: this.clock,
          spec: this.spec,
        });
      } catch (err) {
        this.emit('error', { round, phase: 'pushBatch', error: errorToJson(err) });
        throw err;
      }

      receipts = Array.isArray(receipts) ? receipts : [];
      try {
        this.state = applyReceipts(this.state, receipts);
      } catch (err) {
        this.emit('error', { round, phase: 'applyReceipts', error: errorToJson(err) });
        throw err;
      }

      this.emit('receipts', { round, receipts });
      this.rounds.push({ round, batch, receipts, plan });
    }
  }

  /**
   * 汇总卡点报告：硬卡点实例（含具体组与约束）、失败实例、仍在途实例、各组计数。
   * @param {import('./planner.js').PlanResult} plan
   * @returns {StallReport}
   */
  buildReport(plan) {
    /** @type {StallReport['failures']} */
    const failures = [];
    /** @type {StallReport['stillUpdating']} */
    const stillUpdating = [];

    for (const inst of this.spec.instances) {
      const phase = this.state.phase[inst.id];
      const groups = [...(this.spec.groupsOf.get(inst.id) ?? [])];
      if (phase === PHASE.FAILED) {
        failures.push({ id: inst.id, groups, error: this.state.errors[inst.id] ?? null });
      } else if (phase === PHASE.UPDATING) {
        stillUpdating.push({ id: inst.id, groups });
      }
    }

    return {
      blockedInstances: plan.blocked,
      failures,
      stillUpdating,
      groupStatus: plan.groupStatus,
    };
  }

  /**
   * @param {'completed'|'stalled'} status
   * @param {string} stopReason
   * @param {import('./planner.js').PlanResult} plan
   * @param {StallReport} [report]
   * @returns {RunResult}
   */
  buildResult(status, stopReason, plan, report) {
    return {
      status,
      stopReason,
      state: this.state,
      report: report ?? this.buildReport(plan),
      batches: this.rounds.map((r) => [...r.batch]),
      rounds: this.rounds.map((r) => ({ round: r.round, batch: [...r.batch], receipts: r.receipts })),
      events: this.events.map((e) => ({ ...e })),
    };
  }

  /** 事件里携带的 result 去掉 state/rounds 中的重复大对象，保持事件轻量。 */
  publicResult(result) {
    return {
      status: result.status,
      stopReason: result.stopReason,
      report: result.report,
      batches: result.batches,
    };
  }
}

function structuredCloneSafe(value) {
  return structuredClone(value);
}

function errorToJson(err) {
  if (err instanceof Error) return { name: err.name, message: err.message, code: err.code ?? null };
  return { message: String(err) };
}

/**
 * @typedef {Object} RunnerOptions
 * @property {{now:()=>number}} [clock]
 * @property {(event:RunnerEvent)=>void} [onEvent]
 * @property {boolean} [throwOnStall]
 * @property {number} [maxRounds]
 * @property {import('./state.js').RolloutState} [initialState]
 */
/**
 * @typedef {Object} RoundRecord
 * @property {number} round
 * @property {string[]} batch
 * @property {import('./state.js').Receipt[]} receipts
 * @property {import('./planner.js').PlanResult} plan
 */
/**
 * @typedef {Object} RunnerEvent
 * @property {string} type
 * @property {number} at
 * @property {any} [round]
 * @property {any} [plan]
 * @property {string[]} [batch]
 * @property {import('./state.js').Receipt[]} [receipts]
 * @property {StallReport} [report]
 * @property {{action:any}} [action]
 * @property {{phase:string, error:any}} [error]
 * @property {any} [result]
 */
/**
 * @typedef {Object} StallReport
 * @property {import('./planner.js').BlockedInstance[]} blockedInstances
 * @property {{id:string, groups:string[], error:string|null}[]} failures
 * @property {{id:string, groups:string[]}[]} stillUpdating
 * @property {Record<string, any>} groupStatus
 */
/**
 * @typedef {Object} RunResult
 * @property {'completed'|'stalled'} status
 * @property {string} stopReason
 * @property {import('./state.js').RolloutState} state
 * @property {StallReport} report
 * @property {string[][]} batches
 * @property {{round:number, batch:string[], receipts:import('./state.js').Receipt[]}[]} rounds
 * @property {RunnerEvent[]} events
 */
/**
 * @typedef {Object} PushContext
 * @property {number} round
 * @property {import('./state.js').RolloutState} state
 * @property {{now:()=>number}} clock
 * @property {import('./spec.js').NormalizedSpec} spec
 */
