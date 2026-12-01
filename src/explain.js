/**
 * 选择解释生成器。
 *
 * 所有解释文本只由规范化后的目录快照与请求、评估结果构造，
 * 不读取时钟、不使用随机数、不依赖对象键插入顺序，因此同一份
 * 输入在任意重复调用中得到逐字一致的解释。
 */

const ROLE_LABEL = Object.freeze({
  primary: '主用（primary）',
  backup: '备用（backup）',
});

const DIM_LABEL = Object.freeze({
  zone: '故障区',
  egress: '共享出口',
  endpoint: '端点',
});

const STABILITY_LINE =
  '稳定性保证：解析为纯函数；候选按 priority 升序、id 字典序裁决，与目录条目排列顺序无关；相同目录摘要（digest）与相同请求重复计算，选择与解释逐字一致。';

/**
 * @param {{ all: string[], any: string[], none: string[] }} condition
 * @returns {string}
 */
export function formatCondition(condition) {
  const parts = [];
  if (condition.all.length > 0) parts.push(`必须全部具备 [${condition.all.join(', ')}]`);
  if (condition.any.length > 0) parts.push(`至少具备其一 [${condition.any.join(', ')}]`);
  if (condition.none.length > 0) parts.push(`均不得具备 [${condition.none.join(', ')}]`);
  return parts.length > 0 ? parts.join('；') : '无能力限制（任意端点均可）';
}

/**
 * @param {string[]|null} scope
 * @returns {string}
 */
function formatScope(scope) {
  if (!scope || scope.length === 0) return '不限服务';
  return `服务范围 [${scope.join(', ')}]`;
}

/**
 * @param {{ id: string, priority: number, zone: string, egress: string }} endpoint
 * @returns {string}
 */
function briefEndpoint(endpoint) {
  return `${endpoint.id}(优先顺位=${endpoint.priority}，${DIM_LABEL.zone}=${endpoint.zone}，${DIM_LABEL.egress}=${endpoint.egress})`;
}

/**
 * @param {{ zone: boolean, egress: boolean }} separation
 * @returns {string}
 */
function separationLine(separation) {
  return `隔开约束：${DIM_LABEL.zone}${separation.zone ? '必须不同' : '不要求'}；${DIM_LABEL.egress}${
    separation.egress ? '必须不同' : '不要求'
  }；主用与备用必须是不同端点（强制硬约束）。`;
}

/**
 * 把某个主用候选的全部受阻配对写成中文分句。
 * @param {{ blockedPairs: Array<{ backupEndpointId: string, violations: Array<{ code: string, value: string }> }> }} diagnostic
 * @returns {string}
 */
function describeBlockedPairs(diagnostic) {
  const clauses = [];
  for (const pair of diagnostic.blockedPairs) {
    for (const violation of pair.violations) {
      if (violation.code === 'SHARED_ZONE') {
        clauses.push(`与备用 ${pair.backupEndpointId} 共用${DIM_LABEL.zone} ${violation.value}`);
      } else if (violation.code === 'SHARED_EGRESS') {
        clauses.push(`与备用 ${pair.backupEndpointId} 共用${DIM_LABEL.egress} ${violation.value}`);
      } else if (violation.code === 'SAME_ENDPOINT') {
        clauses.push(`与备用 ${pair.backupEndpointId} 是同一端点，不能互为接替`);
      } else {
        clauses.push(`与备用 ${pair.backupEndpointId} 违反约束 ${violation.code}`);
      }
    }
  }
  return clauses.join('；');
}

/**
 * @param {Record<string, any>} ctx
 * @returns {string[]}
 */
export function buildExplanation(ctx) {
  const { mode, catalog, request, roleEvals, conflicts = [], roleDiagnostics = [], blockedRoles = [] } = ctx;
  /** @type {string[]} */
  const lines = [];

  lines.push(
    `目录快照 version=${catalog.version ?? '未标注'}，digest=${catalog.digest.slice(0, 12)}；共 ${catalog.entryCount} 条目录条目，其中当前可用 ${catalog.availableCount} 条。`,
  );

  for (const roleName of /** @type {Array<'primary'|'backup'>} */ (['primary', 'backup'])) {
    const evaluation = roleEvals[roleName];
    const list = evaluation.candidates.slice(0, 8).map(briefEndpoint).join(' → ');
    const suffix = evaluation.candidates.length > 8 ? ` 等 ${evaluation.candidates.length} 个` : '';
    lines.push(
      `角色「${ROLE_LABEL[roleName]}」能力条件：${formatCondition(evaluation.definition.condition)}；${formatScope(
        evaluation.effectiveScope,
      )}；命中可用候选 ${evaluation.candidates.length} 个，偏好顺序：${list || '（无）'}${suffix}。`,
    );
  }

  lines.push(separationLine(request.separation));

  if (mode === 'selected') {
    const { chosen, skippedDiagnostics = [], alternatives = [] } = ctx;

    for (const diagnostic of skippedDiagnostics) {
      lines.push(
        `首选顺位更靠前的主端点 ${briefEndpoint({
          id: diagnostic.primaryEndpointId,
          priority: diagnostic.priority,
          zone: diagnostic.zone,
          egress: diagnostic.egress,
        })} 没有可满足全部隔开约束的备用：${describeBlockedPairs(
          diagnostic,
        )}；按“总体可用组合优先”的规则跳过该主端点，继续评估其余组合。`,
      );
    }

    const p = chosen.primary;
    const b = chosen.backup;
    const zoneCheck = request.separation.zone ? `${DIM_LABEL.zone} ${p.zone} ≠ ${b.zone}，满足隔开` : '未要求故障区隔开';
    const egressCheck = request.separation.egress
      ? `${DIM_LABEL.egress} ${p.egress} ≠ ${b.egress}，满足隔开`
      : '未要求共享出口隔开';
    lines.push(
      `选定总体最优组合：主用 ${briefEndpoint(p)}（服务 ${p.service}）＋ 备用 ${briefEndpoint(b)}（服务 ${b.service}）。隔开校验：${zoneCheck}；${egressCheck}；两端点互异。`,
    );
    lines.push(
      `排序裁决键 [${chosen.key.join(', ')}]：按角色顺序 ${request.roleOrder.join(' → ')} 依次比较 priority 升序与端点 id 字典序；共评估 ${ctx.evaluatedPairCount} 个主备配对，其中 ${ctx.feasiblePairCount} 个总体可用。`,
    );
    if (alternatives.length > 0) {
      lines.push(
        `其余可行组合（按同一偏好排序）：${alternatives
          .map((/** @type {any} */ alt, /** @type {number} */ index) => `#${index + 2} ${alt.primaryEndpointId}＋${alt.backupEndpointId}`)
          .join('、')}。`,
      );
    }
    lines.push(STABILITY_LINE);
    return lines;
  }

  if (mode === 'blocked-missing') {
    for (const blocked of blockedRoles) {
      lines.push(`角色「${ROLE_LABEL[blocked.role]}」处于阻塞：${blocked.message}`);
    }
    lines.push(
      `未返回端点组：缺失角色无法按条件补齐，冲突约束如下；请补充或更新目录条目（或调整能力条件/服务范围）后，以同一份请求重试。`,
    );
    lines.push(STABILITY_LINE);
    return lines;
  }

  // mode === 'blocked-conflict'
  for (const conflict of conflicts) {
    const pairs = conflict.occurrences
      .map((/** @type {{ primaryEndpointId: string, backupEndpointId: string }} */ occurrence) => `${occurrence.primaryEndpointId} ↔ ${occurrence.backupEndpointId}`)
      .join('、');
    lines.push(
      `冲突约束 ${conflict.code}：要求${DIM_LABEL[conflict.dimension] ?? conflict.dimension}隔开（主备不得取相同值），但配对 ${pairs} 共用${
        DIM_LABEL[conflict.dimension] ?? conflict.dimension
      }=${conflict.sharedValue}。`,
    );
  }
  for (const diagnostic of roleDiagnostics) {
    if (diagnostic.feasibleBackupIds.length > 0) continue;
    lines.push(
      `主用候选 ${briefEndpoint({
        id: diagnostic.primaryEndpointId,
        priority: diagnostic.priority,
        zone: diagnostic.zone,
        egress: diagnostic.egress,
      })} 的全部备用配对均被约束阻断：${describeBlockedPairs(diagnostic)}。`,
    );
  }
  lines.push(
    `未找到总体可用组合；处于阻塞的角色：${blockedRoles.map((/** @type {any} */ r) => `「${ROLE_LABEL[r.role]}」`).join('、')}。请新增位于不同故障区/出口的备用端点、更新目录，或按调用方意图放宽隔开约束后重试。`,
  );
  lines.push(STABILITY_LINE);
  return lines;
}
