/**
 * 纯函数分批规划器。
 *
 * 约束模型（对每个冗余组 g，设本批候选集合为 B）：
 *  1. 就绪下限：B 中所有实例“全体进入更新”后（它们从就绪变为不就绪），
 *     组内仍在服务的就绪实例数 readyAfter(g) = readyNow(g) - |B ∩ g|
 *     必须 >= groups[g].minReady。
 *     （pending 与 updated 阶段都算就绪；updating / failed 不算。）
 *  2. 并行上限：组内已在更新中（上一批回执未终态）的实例数 inFlightNow(g)
 *     加上本批落入该组的数量 |B ∩ g| 必须 <= groups[g].maxParallel。
 *
 * 择批算法严格按给定优先顺序扫描候选，能加入当前批次就加入（贪心、保持优先序），
 * 不能加入时记录是被哪个组的哪条约束卡住。
 */

import { PHASE } from './state.js';
import { toNormalized } from './spec.js';

/**
 * 统计一个组在当前状态下的各阶段数量。
 * @param {import('./state.js').RolloutState} state
 * @param {string[]} memberIds
 * @returns {{total:number, ready:number, pending:number, updated:number, updating:number, failed:number}}
 */
export function groupSnapshot(state, memberIds) {
  const snap = { total: memberIds.length, ready: 0, pending: 0, updated: 0, updating: 0, failed: 0 };
  for (const id of memberIds) {
    const phase = state.phase[id];
    switch (phase) {
      case PHASE.PENDING:
        snap.pending += 1;
        snap.ready += 1;
        break;
      case PHASE.UPDATED:
        snap.updated += 1;
        snap.ready += 1;
        break;
      case PHASE.UPDATING:
        snap.updating += 1;
        break;
      case PHASE.FAILED:
        snap.failed += 1;
        break;
      default:
        throw new Error(`实例 ${id} 处于未知状态: ${String(phase)}`);
    }
  }
  return snap;
}

/**
 * 评估把 candidateId 加入“已选批次 selectedBatch”后是否仍满足它所属的每个组。
 *
 * 注意：selectedBatch 是本次规划中已经贪心选中、但尚未写入运行时状态的实例；
 * 投影时把它们与候选一并视为“进入更新”。
 *
 * @param {import('./state.js').RolloutState} state
 * @param {import('./spec.js').RolloutSpec | import('./spec.js').NormalizedSpec} spec
 * @param {string} candidateId
 * @param {string[]} [selectedBatch] 已选入本批的 id（不含 candidateId）
 * @returns {Blocker[]} 违例列表；空数组表示可以加入
 */
export function evaluateCandidate(state, spec, candidateId, selectedBatch = []) {
  const n = toNormalized(spec);
  const candidateGroups = n.groupsOf.get(candidateId);
  if (!candidateGroups) {
    throw new Error(`evaluateCandidate: 未知实例 id ${candidateId}`);
  }

  const tentative = [...selectedBatch, candidateId];
  /** @type {Blocker[]} */
  const blockers = [];

  for (const gid of candidateGroups) {
    const groupSpec = n.groups[gid];
    const members = n.membersOf.get(gid) ?? [];
    const snap = groupSnapshot(state, members);
    const batchSizeInGroup = tentative.reduce((count, id) => count + (n.groupsOf.get(id)?.includes(gid) ? 1 : 0), 0);

    // 约束 1：就绪下限
    const readyAfter = snap.ready - batchSizeInGroup;
    if (readyAfter < groupSpec.minReady) {
      blockers.push({
        reason: 'min-ready',
        group: gid,
        message:
          `组 ${gid} 要求至少保持 ${groupSpec.minReady} 个就绪；` +
          `当前就绪 ${snap.ready}，本批 ${batchSizeInGroup} 个成员进入更新后仅剩 ${readyAfter} 个` +
          `（缺口 ${groupSpec.minReady - readyAfter}）`,
        minReady: groupSpec.minReady,
        readyBefore: snap.ready,
        batchSizeInGroup,
        readyAfter,
        deficit: groupSpec.minReady - readyAfter,
      });
    }

    // 约束 2：并行上限（含上一批尚未回执终态的在途实例）
    const updatingAfter = snap.updating + batchSizeInGroup;
    if (updatingAfter > groupSpec.maxParallel) {
      blockers.push({
        reason: 'max-parallel',
        group: gid,
        message:
          `组 ${gid} 的并行更新上限为 ${groupSpec.maxParallel}；` +
          `当前在途更新 ${snap.updating} 个，本批 ${batchSizeInGroup} 个成员进入后将有 ${updatingAfter} 个同时更新` +
          `（超出 ${updatingAfter - groupSpec.maxParallel}）`,
        maxParallel: groupSpec.maxParallel,
        updatingBefore: snap.updating,
        batchSizeInGroup,
        updatingAfter,
        excess: updatingAfter - groupSpec.maxParallel,
      });
    }
  }

  return blockers;
}

/**
 * 规划下一批。
 *
 * @param {import('./state.js').RolloutState} state
 * @param {import('./spec.js').RolloutSpec | import('./spec.js').NormalizedSpec} spec
 * @returns {PlanResult}
 */
export function planBatch(state, spec) {
  const n = toNormalized(spec);

  // 只有 pending（尚未成功更新、当前就绪）的实例可作为新批次候选；
  // 已 updated 的不重复下发，updating/failed 不自动重选。
  const candidates = n.order.filter((id) => state.phase[id] === PHASE.PENDING);

  /** @type {string[]} */
  const batch = [];
  /** @type {Decision[]} */
  const decisions = [];

  // 贪心：严格按优先顺序，能加就加。
  for (const id of candidates) {
    const blockers = evaluateCandidate(state, n, id, batch);
    if (blockers.length === 0) {
      batch.push(id);
      decisions.push({ id, selected: true, blockers: [] });
    } else {
      decisions.push({ id, selected: false, blockers });
    }
  }

  // 硬卡点诊断：即使该实例单独成为下一批（不叠加本次已选批次），当前状态下也无法进入更新。
  // 这正是“无法再推进时，被哪些组卡住”的值班视图。
  /** @type {BlockedInstance[]} */
  const blocked = [];
  for (const id of candidates) {
    const aloneBlockers = evaluateCandidate(state, n, id, []);
    if (aloneBlockers.length > 0) {
      blocked.push({ id, groups: [...(n.groupsOf.get(id) ?? [])], blockers: aloneBlockers });
    }
  }

  const groupStatus = {};
  for (const [gid, groupSpec] of Object.entries(n.groups)) {
    groupStatus[gid] = {
      spec: { ...groupSpec },
      ...groupSnapshot(state, n.membersOf.get(gid) ?? []),
    };
  }

  const allUpdated = n.instances.every((inst) => state.phase[inst.id] === PHASE.UPDATED);
  const stalled = candidates.length > 0 && batch.length === 0;

  return {
    batch,
    decisions,
    pending: candidates,
    blocked,
    stalled,
    allUpdated,
    groupStatus,
  };
}

/**
 * 把规划结果渲染成值班员可读的卡点文本（供 CLI / 日志 / 告警使用）。
 * @param {PlanResult} plan
 * @returns {string}
 */
export function formatBlockedReport(plan) {
  if (!plan.blocked || plan.blocked.length === 0) {
    return plan.batch.length > 0 ? `本批可下发 ${plan.batch.length} 个实例: ${plan.batch.join(', ')}` : '没有待更新实例。';
  }
  const lines = [`无法继续推进，${plan.blocked.length} 个实例被以下冗余组卡住:`];
  for (const item of plan.blocked) {
    lines.push(`- 实例 ${item.id}（所属组: ${item.groups.join('、')}）`);
    for (const b of item.blockers) {
      lines.push(`    · [${b.reason}] 组 ${b.group}: ${b.message}`);
    }
  }
  return lines.join('\n');
}

/**
 * @typedef {Object} Blocker
 * @property {'min-ready'|'max-parallel'} reason
 * @property {string} group
 * @property {string} message
 * @property {number} [minReady]
 * @property {number} [readyBefore]
 * @property {number} [batchSizeInGroup]
 * @property {number} [readyAfter]
 * @property {number} [deficit]
 * @property {number} [maxParallel]
 * @property {number} [updatingBefore]
 * @property {number} [updatingAfter]
 * @property {number} [excess]
 */
/**
 * @typedef {Object} Decision
 * @property {string} id
 * @property {boolean} selected
 * @property {Blocker[]} blockers 未入选时：相对“本批已选 + 该候选”的违例
 */
/**
 * @typedef {Object} BlockedInstance
 * @property {string} id
 * @property {string[]} groups
 * @property {Blocker[]} blockers 单独进入更新时的违例（当前状态下的硬卡点）
 */
/**
 * @typedef {Object} PlanResult
 * @property {string[]} batch 本批选中的实例 id（保持优先顺序）
 * @property {Decision[]} decisions 每个候选的择取/跳过决定
 * @property {string[]} pending 当前仍待更新（pending）的实例
 * @property {BlockedInstance[]} blocked 当前状态下单独也无法推进的实例及卡点组
 * @property {boolean} stalled 有待更新实例但本批一个都选不出
 * @property {boolean} allUpdated 全部实例均已收到恢复回执
 * @property {Record<string, object>} groupStatus 各组当前计数与规格
 */
