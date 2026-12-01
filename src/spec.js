/**
 * 输入规格的校验与归一化。
 *
 * 规格（RolloutSpec）形状：
 * ```js
 * {
 *   // 同批择取时的优先顺序；越靠前越优先。可省略（此时用 instances 数组顺序 / instance.priority）。
 *   priorityOrder: ['i-3', 'i-1', ...],
 *   instances: [
 *     { id: 'i-1', groups: ['rg-a', 'rg-b'], priority: 0 } // groups 允许 1~2 个（模型本身不限制上限）
 *   ],
 *   groups: {
 *     'rg-a': { minReady: 2, maxParallel: 1 } // 就绪下限 / 同组并行更新上限
 *   }
 * }
 * ```
 */

export class RolloutValidationError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'RolloutValidationError';
    this.code = 'INVALID_SPEC';
    this.details = details;
  }
}

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const isNonNegativeInteger = (value) => Number.isInteger(value) && value >= 0;
const isPositiveInteger = (value) => Number.isInteger(value) && value >= 1;

/**
 * 校验原始规格，抛出 RolloutValidationError 列出全部结构问题；
 * 通过后返回带索引 Map 的归一化规格（不会修改输入对象）。
 * @param {any} spec
 * @returns {NormalizedSpec}
 */
export function validateSpec(spec) {
  const errors = [];

  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new RolloutValidationError('规格必须是对象 { instances, groups, priorityOrder? }');
  }

  const rawInstances = spec.instances;
  if (!Array.isArray(rawInstances) || rawInstances.length === 0) {
    throw new RolloutValidationError('spec.instances 必须是非空数组');
  }

  const instanceIds = new Set();
  /** @type {Map<string, string[]>} */
  const groupsOf = new Map();

  rawInstances.forEach((inst, index) => {
    const where = `instances[${index}]`;
    if (!inst || typeof inst !== 'object' || Array.isArray(inst)) {
      errors.push(`${where} 必须是对象`);
      return;
    }
    const idLabel = typeof inst.id === 'string' ? inst.id : `#${index}`;
    if (!isNonEmptyString(inst.id)) {
      errors.push(`${where}.id 必须是非空字符串`);
    } else if (instanceIds.has(inst.id)) {
      errors.push(`实例 id 重复: ${inst.id}`);
    } else {
      instanceIds.add(inst.id);
    }

    if (!Array.isArray(inst.groups) || inst.groups.length === 0 || !inst.groups.every(isNonEmptyString)) {
      errors.push(`实例 ${idLabel} 的 groups 必须是非空字符串数组`);
    } else if (new Set(inst.groups).size !== inst.groups.length) {
      errors.push(`实例 ${idLabel} 的 groups 存在重复: [${inst.groups.join(', ')}]`);
    }

    if (inst.priority !== undefined && typeof inst.priority !== 'number') {
      errors.push(`实例 ${idLabel} 的 priority 必须是数字（越小越优先）`);
    }

    groupsOf.set(inst.id, Array.isArray(inst.groups) ? [...inst.groups] : []);
  });

  const rawGroups = spec.groups;
  /** @type {Record<string, {minReady:number, maxParallel:number}>} */
  const groups = {};
  if (!rawGroups || typeof rawGroups !== 'object' || Array.isArray(rawGroups)) {
    errors.push('spec.groups 必须是对象，键为冗余组 id');
  } else {
    for (const [gid, groupSpec] of Object.entries(rawGroups)) {
      if (!groupSpec || typeof groupSpec !== 'object' || Array.isArray(groupSpec)) {
        errors.push(`groups.${gid} 必须是 { minReady, maxParallel } 对象`);
        continue;
      }
      if (!isNonNegativeInteger(groupSpec.minReady)) {
        errors.push(`groups.${gid}.minReady 必须是非负整数（收到 ${JSON.stringify(groupSpec.minReady)}）`);
      }
      if (!isPositiveInteger(groupSpec.maxParallel)) {
        errors.push(`groups.${gid}.maxParallel 必须是正整数（收到 ${JSON.stringify(groupSpec.maxParallel)}）`);
      }
      groups[gid] = { minReady: groupSpec.minReady, maxParallel: groupSpec.maxParallel };
    }

    for (const inst of rawInstances) {
      if (!inst || typeof inst !== 'object' || !Array.isArray(inst.groups)) continue;
      for (const gid of inst.groups) {
        if (isNonEmptyString(gid) && !Object.prototype.hasOwnProperty.call(rawGroups, gid)) {
          errors.push(`实例 ${typeof inst.id === 'string' ? inst.id : '#?'} 引用了未在 groups 中定义的冗余组: ${gid}`);
        }
      }
    }
  }

  if (spec.priorityOrder !== undefined) {
    const order = spec.priorityOrder;
    if (!Array.isArray(order) || !order.every(isNonEmptyString)) {
      errors.push('spec.priorityOrder 必须是字符串数组');
    } else {
      const seen = new Set();
      for (const id of order) {
        if (seen.has(id)) errors.push(`priorityOrder 中 id 重复: ${id}`);
        seen.add(id);
        if (!instanceIds.has(id)) errors.push(`priorityOrder 引用了不存在的实例: ${id}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new RolloutValidationError(`规格校验失败，共 ${errors.length} 个问题:\n - ${errors.join('\n - ')}`, {
      errors,
    });
  }

  return normalizeSpec(spec, { groups, groupsOf });
}

/**
 * 把已校验的规格整理成规划器使用的索引结构。
 * @param {RolloutSpec} spec
 * @param {object} [prebuilt]
 * @returns {NormalizedSpec}
 */
export function normalizeSpec(spec, prebuilt) {
  /** @type {Map<string, string[]>} */
  const groupsOf = prebuilt?.groupsOf ?? new Map();
  /** @type {Record<string, {minReady:number, maxParallel:number}>} */
  const groups = prebuilt?.groups ?? {};

  if (!prebuilt) {
    for (const inst of spec.instances) groupsOf.set(inst.id, [...inst.groups]);
    for (const [gid, g] of Object.entries(spec.groups)) {
      groups[gid] = { minReady: g.minReady, maxParallel: g.maxParallel };
    }
  }

  /** @type {Map<string, string[]>} */
  const membersOf = new Map(Object.keys(groups).map((gid) => [gid, []]));
  for (const [id, memberships] of groupsOf) {
    for (const gid of memberships) {
      if (membersOf.has(gid)) membersOf.get(gid).push(id);
    }
  }

  const order = resolvePriorityOrder(spec);

  return {
    raw: spec,
    instances: spec.instances.map((inst) => ({ id: inst.id, groups: [...inst.groups] })),
    groups,
    groupsOf,
    membersOf,
    order,
  };
}

/**
 * 接受原始规格或已归一化规格，统一返回归一化结果。
 * @param {RolloutSpec | NormalizedSpec} spec
 * @returns {NormalizedSpec}
 */
export function toNormalized(spec) {
  if (spec && typeof spec === 'object' && spec.groupsOf instanceof Map && spec.membersOf instanceof Map) {
    return spec;
  }
  return validateSpec(spec);
}

/**
 * 按优先顺序返回全部实例 id：
 * 1. priorityOrder 中显式列出的 id 按其下标排序；
 * 2. 未列出的 id 排在其后，按 instance.priority（数字越小越优先）再按 instances 数组下标；
 * 3. 任何情况下都以 instances 数组下标作为最终稳定次序。
 * @param {RolloutSpec} spec
 * @returns {string[]}
 */
export function resolvePriorityOrder(spec) {
  const indexOf = new Map(spec.instances.map((inst, index) => [inst.id, index]));
  const explicitRank = new Map();
  if (Array.isArray(spec.priorityOrder)) {
    spec.priorityOrder.forEach((id, index) => explicitRank.set(id, index));
  }

  return [...spec.instances]
    .map((inst) => inst.id)
    .sort((a, b) => {
      const ia = indexOf.get(a);
      const ib = indexOf.get(b);
      const pa = spec.instances[ia].priority;
      const pb = spec.instances[ib].priority;
      const ra = explicitRank.has(a) ? [0, explicitRank.get(a)] : [1, typeof pa === 'number' ? pa : ia];
      const rb = explicitRank.has(b) ? [0, explicitRank.get(b)] : [1, typeof pb === 'number' ? pb : ib];
      if (ra[0] !== rb[0]) return ra[0] - rb[0];
      if (ra[1] !== rb[1]) return ra[1] - rb[1];
      return ia - ib;
    });
}

/**
 * @typedef {Object} GroupSpec
 * @property {number} minReady 组内任意时刻必须保持的就绪实例数（非负整数）
 * @property {number} maxParallel 组内同时处于更新中（已下发、未收到终态回执）的实例上限（正整数）
 */
/**
 * @typedef {Object} InstanceSpec
 * @property {string} id
 * @property {string[]} groups 所属冗余组 id 列表（题面允许同时属于两个组）
 * @property {number} [priority] 可选优先级，数值越小越优先（未使用 priorityOrder 时生效）
 */
/**
 * @typedef {Object} RolloutSpec
 * @property {InstanceSpec[]} instances
 * @property {Record<string, GroupSpec>} groups
 * @property {string[]} [priorityOrder]
 */
/**
 * @typedef {Object} NormalizedSpec
 * @property {RolloutSpec} raw
 * @property {{id:string, groups:string[]}[]} instances
 * @property {Record<string, GroupSpec>} groups
 * @property {Map<string, string[]>} groupsOf 实例 id -> 所属组
 * @property {Map<string, string[]>} membersOf 组 id -> 成员实例 id
 * @property {string[]} order 按优先顺序排列的全部实例 id
 */
