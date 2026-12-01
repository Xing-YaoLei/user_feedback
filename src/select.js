import { compareKeyArray, compareText, sha256Hex } from './canonical.js';
import { isEndpointAvailable, normalizeCatalog, normalizeRequest } from './normalize.js';
import { buildExplanation } from './explain.js';

export const SCHEMA_VERSION = 'code-230.combination-discovery/v1';

/**
 * @typedef {Object} NormalizedEndpoint
 * @property {string} id
 * @property {string} service
 * @property {string[]} capabilities
 * @property {number} priority 优先顺位，数值越小越优先（1 = 首选）
 * @property {string} zone 故障区
 * @property {string} egress 共享出口
 * @property {Array<'primary'|'backup'>} [roleAffinity] 可选目录侧角色归属；缺省表示两角色皆可
 * @property {string} [address]
 * @property {string} [status]
 * @property {boolean} [healthy]
 * @property {string} [updatedAt]
 * @property {Record<string, unknown>} [metadata]
 */

/**
 * @typedef {Object} CapabilityCondition
 * @property {string[]} all 必须全部具备
 * @property {string[]} any 至少具备其一（为空表示不限制）
 * @property {string[]} none 均不得具备
 */

/**
 * @typedef {Object} SeparationPolicy
 * @property {boolean} zone 是否要求主备故障区不同
 * @property {boolean} egress 是否要求主备共享出口不同
 * @property {boolean} distinctEndpoints 主备端点互异（强制）
 */

/**
 * @typedef {Object} NormalizedRole
 * @property {'primary'|'backup'} role
 * @property {CapabilityCondition} condition
 * @property {string[]|null} service
 * @property {string} [label]
 */

/**
 * @typedef {Object} NormalizedRequest
 * @property {string} [requestId]
 * @property {string} [catalogVersion]
 * @property {string[]|null} service
 * @property {{ primary: NormalizedRole, backup: NormalizedRole }} roles
 * @property {Array<'primary'|'backup'>} roleOrder
 * @property {SeparationPolicy} separation
 * @property {number} maxAlternatives
 */

/**
 * @typedef {Object} NormalizedCatalog
 * @property {string|null} version
 * @property {string|null} updatedAt
 * @property {string|null} source
 * @property {NormalizedEndpoint[]} entries
 * @property {number} entryCount
 * @property {number} availableCount
 * @property {string} digest
 */

/**
 * @typedef {Object} Violation
 * @property {'SAME_ENDPOINT'|'SHARED_ZONE'|'SHARED_EGRESS'} code
 * @property {'endpoint'|'zone'|'egress'} dimension
 * @property {string} value
 * @property {string} message
 */

/**
 * @typedef {Object} PairConflictRecord
 * @property {string} primaryEndpointId
 * @property {string} backupEndpointId
 * @property {Violation[]} violations
 */

/**
 * 能力条件匹配：all 全满足、any 至少一个（any 为空不限制）、none 全不出现。
 * @param {NormalizedEndpoint} endpoint
 * @param {CapabilityCondition} condition
 * @returns {boolean}
 */
export function matchesCondition(endpoint, condition) {
  const capabilities = new Set(endpoint.capabilities);
  if (!condition.all.every((capability) => capabilities.has(capability))) return false;
  if (condition.any.length > 0 && !condition.any.some((capability) => capabilities.has(capability))) {
    return false;
  }
  if (condition.none.some((capability) => capabilities.has(capability))) return false;
  return true;
}

/**
 * @param {string} endpointService
 * @param {string[]|null} scope
 * @returns {boolean}
 */
function scopeMatches(endpointService, scope) {
  if (!scope || scope.length === 0) return true;
  return scope.includes(endpointService);
}

/** 偏好排序：priority 升序，平手按 id 字典序，保证完全确定。 */
function preferenceCompare(a, b) {
  return a.priority - b.priority || compareText(a.id, b.id);
}

/**
 * @param {NormalizedEndpoint} primary
 * @param {NormalizedEndpoint} backup
 * @param {SeparationPolicy} policy
 * @returns {Violation[]}
 */
function evaluateViolations(primary, backup, policy) {
  /** @type {Violation[]} */
  const violations = [];
  if (primary.id === backup.id) {
    violations.push({
      code: 'SAME_ENDPOINT',
      dimension: 'endpoint',
      value: primary.id,
      message: `主用与备用不能是同一个端点 ${primary.id}`,
    });
  }
  if (policy.zone && primary.zone === backup.zone) {
    violations.push({
      code: 'SHARED_ZONE',
      dimension: 'zone',
      value: primary.zone,
      message: `主备共用故障区 ${primary.zone}`,
    });
  }
  if (policy.egress && primary.egress === backup.egress) {
    violations.push({
      code: 'SHARED_EGRESS',
      dimension: 'egress',
      value: primary.egress,
      message: `主备共用共享出口 ${primary.egress}`,
    });
  }
  return violations;
}

/**
 * @param {'primary'|'backup'} roleName
 * @param {NormalizedRole} definition
 * @param {string[]|null} topScope
 * @param {NormalizedEndpoint[]} entries
 */
function evaluateRole(roleName, definition, topScope, entries) {
  const effectiveScope = definition.service ?? topScope;
  /** @type {NormalizedEndpoint[]} */
  const scopeMatched = [];
  /** @type {NormalizedEndpoint[]} */
  const roleMatched = [];
  /** @type {NormalizedEndpoint[]} */
  const conditionMatched = [];

  for (const endpoint of entries) {
    if (!scopeMatches(endpoint.service, effectiveScope)) continue;
    scopeMatched.push(endpoint);
    // 目录侧可选角色归属：声明了归属但不含本角色的端点不进入该角色候选。
    if (endpoint.roleAffinity && !endpoint.roleAffinity.includes(roleName)) continue;
    roleMatched.push(endpoint);
    if (!matchesCondition(endpoint, definition.condition)) continue;
    conditionMatched.push(endpoint);
  }

  const candidates = conditionMatched.filter(isEndpointAvailable).sort(preferenceCompare);

  /** @type {string|null} */
  let blockReasonCode = null;
  /** @type {Record<string, unknown>|undefined} */
  let blockDetail;
  if (candidates.length === 0) {
    if (effectiveScope && scopeMatched.length === 0) {
      blockReasonCode = 'NO_ENDPOINT_IN_SERVICE_SCOPE';
      blockDetail = { scope: effectiveScope, condition: definition.condition };
    } else if (roleMatched.length === 0) {
      blockReasonCode = 'NO_ROLE_AFFINITY';
      blockDetail = {
        role: roleName,
        scope: effectiveScope ?? null,
        scopeMatchedIds: scopeMatched.map((endpoint) => endpoint.id),
      };
    } else if (conditionMatched.length === 0) {
      blockReasonCode = 'NO_CAPABILITY_MATCH';
      blockDetail = {
        condition: definition.condition,
        scope: effectiveScope ?? null,
        scopeMatchCount: scopeMatched.length,
        roleMatchCount: roleMatched.length,
      };
    } else {
      blockReasonCode = 'ALL_MATCHING_ENDPOINTS_UNAVAILABLE';
      blockDetail = {
        condition: definition.condition,
        scope: effectiveScope ?? null,
        unavailable: conditionMatched.map((endpoint) => ({
          id: endpoint.id,
          status: endpoint.status ?? null,
          healthy: endpoint.healthy ?? null,
        })),
      };
    }
  }

  return {
    role: roleName,
    definition,
    effectiveScope,
    scopeMatched,
    roleMatched,
    conditionMatched,
    candidates,
    blockReasonCode,
    blockDetail,
  };
}

/**
 * 输出用端点视图：只暴露稳定的领域字段，不泄漏内部规范化痕迹。
 * @param {NormalizedEndpoint} endpoint
 * @returns {Record<string, unknown>}
 */
function endpointView(endpoint) {
  /** @type {Record<string, unknown>} */
  const view = {
    id: endpoint.id,
    service: endpoint.service,
    capabilities: [...endpoint.capabilities],
    priority: endpoint.priority,
    zone: endpoint.zone,
    egress: endpoint.egress,
  };
  if (endpoint.roleAffinity !== undefined) view.roleAffinity = [...endpoint.roleAffinity];
  if (endpoint.address !== undefined) view.address = endpoint.address;
  if (endpoint.status !== undefined) view.status = endpoint.status;
  if (endpoint.healthy !== undefined) view.healthy = endpoint.healthy;
  if (endpoint.updatedAt !== undefined) view.updatedAt = endpoint.updatedAt;
  if (endpoint.metadata !== undefined) view.metadata = endpoint.metadata;
  return view;
}

/**
 * @param {NormalizedRequest} request
 * @returns {Record<string, unknown>}
 */
function requestEcho(request) {
  return {
    ...(request.requestId !== undefined ? { requestId: request.requestId } : {}),
    ...(request.catalogVersion !== undefined ? { catalogVersion: request.catalogVersion } : {}),
    service: request.service ?? null,
    roles: {
      primary: { capabilities: request.roles.primary.condition, service: request.roles.primary.service ?? null },
      backup: { capabilities: request.roles.backup.condition, service: request.roles.backup.service ?? null },
    },
    roleOrder: [...request.roleOrder],
    separation: { ...request.separation },
    maxAlternatives: request.maxAlternatives,
  };
}

/**
 * 组合发现核心：枚举全部主备配对，施加硬约束，按角色偏好的字典序选择，
 * 并产出稳定的诊断与中文解释。纯函数，不读取时钟/随机数/外部状态。
 *
 * @param {NormalizedCatalog} catalog
 * @param {NormalizedRequest} request
 * @returns {Record<string, any>}
 */
export function evaluateCombination(catalog, request) {
  const primaryEvaluation = evaluateRole('primary', request.roles.primary, request.service, catalog.entries);
  const backupEvaluation = evaluateRole('backup', request.roles.backup, request.service, catalog.entries);
  const roleEvals = { primary: primaryEvaluation, backup: backupEvaluation };

  /** @type {Array<{ primary: NormalizedEndpoint, backup: NormalizedEndpoint, key: Array<number|string> }>} */
  const feasiblePairs = [];
  /** @type {PairConflictRecord[]} */
  const pairConflicts = [];

  for (const primary of primaryEvaluation.candidates) {
    for (const backup of backupEvaluation.candidates) {
      const violations = evaluateViolations(primary, backup, request.separation);
      if (violations.length === 0) {
        /** @type {Array<number|string>} */
        const key = [];
        for (const roleName of request.roleOrder) {
          const endpoint = roleName === 'primary' ? primary : backup;
          key.push(endpoint.priority, endpoint.id);
        }
        feasiblePairs.push({ primary, backup, key });
      } else {
        pairConflicts.push({
          primaryEndpointId: primary.id,
          backupEndpointId: backup.id,
          violations,
        });
      }
    }
  }

  feasiblePairs.sort((a, b) => compareKeyArray(a.key, b.key));

  // 汇总去重后的冲突约束（维度 + 共享取值），并保留具体配对证据。
  /** @type {Map<string, { code: string, dimension: string, constraint: { type: string, dimension: string }, sharedValue: string, occurrences: Array<{ primaryEndpointId: string, backupEndpointId: string }> }>} */
  const conflictMap = new Map();
  for (const record of pairConflicts) {
    for (const violation of record.violations) {
      const mapKey = `${violation.code}\u0000${violation.dimension}\u0000${violation.value}`;
      let conflict = conflictMap.get(mapKey);
      if (!conflict) {
        conflict = {
          code: violation.code,
          dimension: violation.dimension,
          constraint: { type: 'distinct', dimension: violation.dimension },
          sharedValue: violation.value,
          occurrences: [],
        };
        conflictMap.set(mapKey, conflict);
      }
      conflict.occurrences.push({
        primaryEndpointId: record.primaryEndpointId,
        backupEndpointId: record.backupEndpointId,
      });
    }
  }
  const conflicts = [...conflictMap.values()]
    .map((conflict) => ({
      ...conflict,
      occurrences: [...conflict.occurrences].sort(
        (a, b) =>
          compareText(a.primaryEndpointId, b.primaryEndpointId) ||
          compareText(a.backupEndpointId, b.backupEndpointId),
      ),
    }))
    .sort(
      (a, b) =>
        compareText(a.dimension, b.dimension) ||
        compareText(a.sharedValue, b.sharedValue) ||
        compareText(a.code, b.code),
    );

  // 每个主用候选的配对诊断（解释“首选主端点为何被跳过”）。
  const roleDiagnostics = primaryEvaluation.candidates.map((primary, index) => {
    const blockedPairs = pairConflicts.filter((record) => record.primaryEndpointId === primary.id);
    return {
      preferenceIndex: index,
      primaryEndpointId: primary.id,
      priority: primary.priority,
      zone: primary.zone,
      egress: primary.egress,
      feasibleBackupIds: feasiblePairs.filter((pair) => pair.primary.id === primary.id).map((pair) => pair.backup.id),
      blockedPairCount: blockedPairs.length,
      blockedPairs: blockedPairs.map((record) => ({
        backupEndpointId: record.backupEndpointId,
        violations: record.violations.map((violation) => ({
          code: violation.code,
          dimension: violation.dimension,
          value: violation.value,
          message: violation.message,
        })),
      })),
    };
  });

  const catalogView = {
    version: catalog.version,
    digest: catalog.digest,
    entryCount: catalog.entryCount,
    availableCount: catalog.availableCount,
    updatedAt: catalog.updatedAt,
  };
  const requestView = requestEcho(request);
  const slimPairConflicts = pairConflicts.map((record) => ({
    primaryEndpointId: record.primaryEndpointId,
    backupEndpointId: record.backupEndpointId,
    violations: record.violations.map(({ code, dimension, value }) => ({ code, dimension, value })),
  }));

  /** @type {Record<string, any>} */
  const envelopeBase = {
    schemaVersion: SCHEMA_VERSION,
    request: requestView,
    catalog: catalogView,
  };

  // 情形一：某个角色没有任何可用候选 —— 返回阻塞角色与缺失原因。
  /** @type {Array<{ role: 'primary'|'backup', blocked: true, reasonCode: string, message: string, detail?: Record<string, unknown> }>} */
  const blockedRoles = [];
  for (const roleName of /** @type {Array<'primary'|'backup'>} */ (['primary', 'backup'])) {
    const evaluation = roleEvals[roleName];
    if (evaluation.candidates.length > 0) continue;
    const roleLabel = roleName === 'primary' ? '主用' : '备用';
    let message;
    if (evaluation.blockReasonCode === 'NO_ENDPOINT_IN_SERVICE_SCOPE') {
      const scope = /** @type {string[]|undefined} */ (evaluation.blockDetail?.scope);
      message = `${roleLabel}角色在服务范围 [${scope?.join(', ') ?? ''}] 内没有任何目录条目`;
    } else if (evaluation.blockReasonCode === 'NO_ROLE_AFFINITY') {
      const ids = /** @type {string[]|undefined} */ (evaluation.blockDetail?.scopeMatchedIds);
      message = `${roleLabel}角色的能力条件有服务内端点，但目录角色归属（role/roles/tier）中没有任何端点被划给${roleLabel}角色（服务内端点：${ids?.join(', ') ?? '无'}）`;
    } else if (evaluation.blockReasonCode === 'NO_CAPABILITY_MATCH') {
      const condition = /** @type {CapabilityCondition|undefined} */ (evaluation.blockDetail?.condition);
      message = `${roleLabel}角色没有端点满足能力条件（all=[${condition?.all.join(', ') ?? ''}]，any=[${condition?.any.join(', ') ?? ''}]，none=[${condition?.none.join(', ') ?? ''}]）`;
    } else {
      message = `${roleLabel}角色的能力命中端点全部处于停用/退役/不健康状态`;
    }
    blockedRoles.push({
      role: roleName,
      blocked: true,
      reasonCode: evaluation.blockReasonCode ?? 'NO_ELIGIBLE_ENDPOINT',
      message,
      ...(evaluation.blockDetail ? { detail: evaluation.blockDetail } : {}),
    });
  }

  const roleStatus = {
    primary: {
      candidateCount: primaryEvaluation.candidates.length,
      state: primaryEvaluation.candidates.length > 0 ? 'eligible' : 'missing',
      ...(primaryEvaluation.blockReasonCode ? { reasonCode: primaryEvaluation.blockReasonCode } : {}),
    },
    backup: {
      candidateCount: backupEvaluation.candidates.length,
      state: backupEvaluation.candidates.length > 0 ? 'eligible' : 'missing',
      ...(backupEvaluation.blockReasonCode ? { reasonCode: backupEvaluation.blockReasonCode } : {}),
    },
  };

  if (blockedRoles.length > 0) {
    const result = {
      ...envelopeBase,
      ok: false,
      status: 'blocked',
      code: 'MISSING_ROLE_ENDPOINT',
      blockedRoles,
      roleStatus,
      conflicts,
      pairConflicts: slimPairConflicts,
      roleDiagnostics,
      warnings: [],
    };
    result.explanation = buildExplanation({
      mode: 'blocked-missing',
      catalog: catalogView,
      request: requestView,
      roleEvals,
      conflicts,
      roleDiagnostics,
      blockedRoles,
    });
    return result;
  }

  // 情形二：两个角色都有候选，但不存在满足全部约束的配对 —— 返回冲突约束。
  if (feasiblePairs.length === 0) {
    const conflictCodes = new Set(conflicts.map((conflict) => conflict.code));
    const code =
      conflictCodes.has('SHARED_ZONE') || conflictCodes.has('SHARED_EGRESS')
        ? 'SEPARATION_CONFLICT'
        : 'NO_FEASIBLE_COMBINATION';
    /** @type {Array<{ role: 'primary'|'backup', blocked: true, reasonCode: string, message: string, candidateCount: number }>} */
    const conflictBlockedRoles = [
      {
        role: 'primary',
        blocked: true,
        reasonCode: 'NO_FEASIBLE_COMBINATION',
        message: '主用候选存在，但与全部备用候选的配对都违反隔开或互异约束',
        candidateCount: primaryEvaluation.candidates.length,
      },
      {
        role: 'backup',
        blocked: true,
        reasonCode: 'NO_FEASIBLE_COMBINATION',
        message: '备用候选存在，但与全部主用候选的配对都违反隔开或互异约束',
        candidateCount: backupEvaluation.candidates.length,
      },
    ];
    const result = {
      ...envelopeBase,
      ok: false,
      status: 'blocked',
      code,
      blockedRoles: conflictBlockedRoles,
      roleStatus: {
        primary: { candidateCount: primaryEvaluation.candidates.length, state: 'unassigned' },
        backup: { candidateCount: backupEvaluation.candidates.length, state: 'unassigned' },
      },
      conflicts,
      pairConflicts: slimPairConflicts,
      roleDiagnostics,
      warnings: [],
    };
    result.explanation = buildExplanation({
      mode: 'blocked-conflict',
      catalog: catalogView,
      request: requestView,
      roleEvals,
      conflicts,
      roleDiagnostics,
      blockedRoles: conflictBlockedRoles,
    });
    return result;
  }

  // 情形三：存在可行组合 —— 取偏好排序第一的配对。
  const chosen = feasiblePairs[0];
  const chosenPrimaryIndex = primaryEvaluation.candidates.findIndex((endpoint) => endpoint.id === chosen.primary.id);
  const skippedDiagnostics = roleDiagnostics.filter(
    (diagnostic) => diagnostic.preferenceIndex < chosenPrimaryIndex && diagnostic.feasibleBackupIds.length === 0,
  );
  const alternatives = feasiblePairs.slice(1, request.maxAlternatives + 1).map((pair, index) => ({
    rank: index + 2,
    key: pair.key,
    primaryEndpointId: pair.primary.id,
    backupEndpointId: pair.backup.id,
    primary: endpointView(pair.primary),
    backup: endpointView(pair.backup),
  }));

  const combinationId = `combo_${sha256Hex({
    schema: SCHEMA_VERSION,
    catalogDigest: catalog.digest,
    request: requestView,
    roleOrder: request.roleOrder,
    pair: { primary: chosen.primary.id, backup: chosen.backup.id },
  }).slice(0, 16)}`;

  const result = {
    ...envelopeBase,
    ok: true,
    status: 'selected',
    code: 'SELECTED',
    combinationId,
    selected: {
      combinationId,
      roles: {
        primary: {
          role: 'primary',
          preferenceIndex: chosenPrimaryIndex,
          endpoint: endpointView(chosen.primary),
          condition: request.roles.primary.condition,
        },
        backup: {
          role: 'backup',
          preferenceIndex: backupEvaluation.candidates.findIndex((endpoint) => endpoint.id === chosen.backup.id),
          endpoint: endpointView(chosen.backup),
          condition: request.roles.backup.condition,
        },
      },
      members: [
        { role: 'primary', ...endpointView(chosen.primary) },
        { role: 'backup', ...endpointView(chosen.backup) },
      ],
      separationSatisfied: {
        distinctEndpoints: chosen.primary.id !== chosen.backup.id,
        zoneDifferent: !request.separation.zone || chosen.primary.zone !== chosen.backup.zone,
        egressDifferent: !request.separation.egress || chosen.primary.egress !== chosen.backup.egress,
      },
      skippedPrimaryEndpointIds: skippedDiagnostics.map((diagnostic) => diagnostic.primaryEndpointId),
    },
    ranking: {
      strategy: 'lexicographic-role-preference',
      roleOrder: [...request.roleOrder],
      tieBreaks: ['priority ascending', 'endpoint id lexicographic'],
      key: chosen.key,
      candidateCounts: {
        primary: primaryEvaluation.candidates.length,
        backup: backupEvaluation.candidates.length,
      },
      evaluatedPairCount: primaryEvaluation.candidates.length * backupEvaluation.candidates.length,
      feasiblePairCount: feasiblePairs.length,
    },
    alternatives,
    // 成功时完整的配对评估证据收拢在 diagnostics 中；顶层保持“已选定”语义。
    diagnostics: {
      conflicts,
      pairConflicts: slimPairConflicts,
      roleDiagnostics,
    },
    warnings: [],
  };
  result.explanation = buildExplanation({
    mode: 'selected',
    catalog: catalogView,
    request: requestView,
    roleEvals,
    conflicts,
    roleDiagnostics,
    blockedRoles: [],
    chosen,
    skippedDiagnostics,
    alternatives,
    evaluatedPairCount: result.ranking.evaluatedPairCount,
    feasiblePairCount: feasiblePairs.length,
  });
  return result;
}

/**
 * 组合发现主入口（纯函数）。
 *
 * 两种调用方式等价：
 * ```js
 * resolveCombination(catalog, request)
 * resolveCombination({ catalog, request })
 * ```
 * 第一个参数也可以是带 `getSnapshot()` 的 CatalogStore。
 *
 * @param {unknown} catalogOrOptions 目录数组/目录对象/CatalogStore，或 `{ catalog, request }`
 * @param {unknown} [requestInput] 组合请求
 * @returns {Record<string, any>} 选择结果（ok:true）或阻塞诊断（ok:false）
 */
export function resolveCombination(catalogOrOptions, requestInput) {
  let catalogInput = catalogOrOptions;
  let request = requestInput;

  if (request === undefined && catalogOrOptions && typeof catalogOrOptions === 'object' && !Array.isArray(catalogOrOptions) && 'request' in catalogOrOptions) {
    const options = /** @type {{ catalog?: unknown, request?: unknown }} */ (catalogOrOptions);
    catalogInput = options.catalog;
    request = options.request;
  }

  if (catalogInput && typeof catalogInput === 'object' && typeof /** @type {any} */ (catalogInput).getSnapshot === 'function') {
    catalogInput = /** @type {any} */ (catalogInput).getSnapshot();
  }

  const catalog = normalizeCatalog(catalogInput);
  const normalizedRequest = normalizeRequest(request);
  return evaluateCombination(catalog, normalizedRequest);
}
