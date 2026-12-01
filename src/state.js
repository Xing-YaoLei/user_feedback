/**
 * 实例运行时状态与状态迁移（全部为纯函数，返回新状态，便于测试与重放）。
 *
 * 阶段（phase）：
 * - pending   尚未在本次推送中更新，当前仍在提供服务（视为就绪），可被规划器选中；
 * - updating  批次已全体进入更新、尚未收到终态回执（暂时退出就绪），计入组内并行数；
 * - updated   已收到恢复回执，重新就绪（新版本），不再被选中；
 * - failed    收到失败回执（或值班员标记），当前不就绪，等待人工处理。
 */

import { RolloutValidationError, toNormalized } from './spec.js';

export const PHASE = Object.freeze({
  PENDING: 'pending',
  UPDATING: 'updating',
  UPDATED: 'updated',
  FAILED: 'failed',
});

/**
 * 由规格创建初始状态：所有实例均为 pending（题设：推送前目标实例都在就绪服务）。
 * @param {import('./spec.js').RolloutSpec | import('./spec.js').NormalizedSpec} spec
 * @returns {RolloutState}
 */
export function createInitialState(spec) {
  const normalized = toNormalized(spec);
  return {
    phase: Object.fromEntries(normalized.instances.map((inst) => [inst.id, PHASE.PENDING])),
    /** 已应用的全部回执（按到达顺序） */
    receipts: [],
    /** instanceId -> 最近一次失败原因 */
    errors: {},
  };
}

/**
 * 标记一批实例“全体进入更新”：pending -> updating。
 * 规划器的可行性投影已包含该迁移；运行器在调用适配器前调用本函数。
 * @param {RolloutState} state
 * @param {string[]} batch
 * @returns {RolloutState}
 */
export function markDispatched(state, batch) {
  const phase = { ...state.phase };
  for (const id of batch) {
    if (!Object.prototype.hasOwnProperty.call(phase, id)) {
      throw new RolloutValidationError(`markDispatched 收到未知实例 id: ${id}`);
    }
    phase[id] = PHASE.UPDATING;
  }
  return { ...state, phase };
}

/**
 * 应用一批回执，返回新状态。
 * 回执形状：{ instanceId: string, ok: true, at?: number, note?: string }
 *          { instanceId: string, ok: false, error?: string, at?: number }
 * 未出现在回执中的实例保持原阶段（典型情况：只确认了部分实例恢复）。
 * @param {RolloutState} state
 * @param {Receipt[]} receipts
 * @returns {RolloutState}
 */
export function applyReceipts(state, receipts) {
  if (!Array.isArray(receipts)) {
    throw new RolloutValidationError('receipts 必须是数组');
  }
  const phase = { ...state.phase };
  const errors = { ...state.errors };
  const applied = [];

  for (const receipt of receipts) {
    if (!receipt || typeof receipt !== 'object') {
      throw new RolloutValidationError('每条回执必须是对象');
    }
    const { instanceId, ok } = receipt;
    if (typeof instanceId !== 'string' || instanceId.length === 0) {
      throw new RolloutValidationError(`回执缺少有效的 instanceId: ${JSON.stringify(receipt)}`);
    }
    if (!Object.prototype.hasOwnProperty.call(phase, instanceId)) {
      throw new RolloutValidationError(`回执引用了未知实例: ${instanceId}`);
    }
    if (ok === true) {
      phase[instanceId] = PHASE.UPDATED;
      delete errors[instanceId];
    } else if (ok === false) {
      phase[instanceId] = PHASE.FAILED;
      errors[instanceId] = typeof receipt.error === 'string' && receipt.error ? receipt.error : '更新失败（回执未给出原因）';
    } else {
      throw new RolloutValidationError(`回执 ${instanceId} 的 ok 必须是布尔值，收到 ${JSON.stringify(ok)}`);
    }
    applied.push({ ...receipt });
  }

  return { phase, errors, receipts: [...state.receipts, ...applied] };
}

/**
 * 值班员操作（卡点处理闭环）：
 * - { type: 'requeue', ids }     将 failed/updating 实例重新置为 pending，下一轮重新参与择批；
 * - { type: 'mark-ready', ids } 人工确认实例已恢复，直接置为 updated（重新计入就绪名额）。
 * @param {RolloutState} state
 * @param {{type:'requeue'|'mark-ready', ids:string[]}} action
 * @returns {RolloutState}
 */
export function applyOperatorAction(state, action) {
  if (!action || typeof action !== 'object') {
    throw new RolloutValidationError('operator action 必须是 { type, ids }');
  }
  const ids = action.ids;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string')) {
    throw new RolloutValidationError('operator action.ids 必须是非空字符串数组');
  }
  const phase = { ...state.phase };
  const errors = { ...state.errors };

  for (const id of ids) {
    if (!Object.prototype.hasOwnProperty.call(phase, id)) {
      throw new RolloutValidationError(`值班操作引用了未知实例: ${id}`);
    }
    if (action.type === 'requeue') {
      phase[id] = PHASE.PENDING;
      delete errors[id];
    } else if (action.type === 'mark-ready') {
      phase[id] = PHASE.UPDATED;
      delete errors[id];
    } else {
      throw new RolloutValidationError(`未知的值班操作类型: ${action.type}`);
    }
  }

  return { ...state, phase, errors };
}

/**
 * @typedef {Object} Receipt
 * @property {string} instanceId
 * @property {boolean} ok
 * @property {number} [at]
 * @property {string} [error]
 * @property {string} [note]
 */
/**
 * @typedef {Object} RolloutState
 * @property {Record<string, import('./state.js').PHASE[keyof import('./state.js').PHASE]>} phase
 * @property {Receipt[]} receipts
 * @property {Record<string, string>} errors
 */
