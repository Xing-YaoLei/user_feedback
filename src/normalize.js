import { DiscoveryError, ErrorCodes } from './errors.js';
import { compareText, sha256Hex } from './canonical.js';

/**
 * 目录条目字段别名：题面字段为 id / service / capabilities / priority /
 * zone（故障区）/ egress（共享出口）。这里同时兼容常见英文/中文命名，
 * 规范化后的内部模型一律使用题面 canonical 名称。
 */
const ENTRY_FIELD_ALIASES = /** @type {const} */ ({
  id: ['id', 'endpointId', 'endpoint_id', 'endpointID', 'key'],
  service: ['service', 'serviceName', 'service_name', 'serviceId', 'svc', 'app'],
  capabilities: [
    'capabilities',
    'capability',
    'supportedCapabilities',
    'callCapabilities',
    'caps',
    'abilities',
    'features',
  ],
  priority: ['priority', 'priorityOrder', 'priorityRank', 'rank', 'order', 'seq', 'sequence', 'preference', 'weight'],
  zone: ['zone', 'zoneId', 'zone_id', 'failureZone', 'faultZone', 'availabilityZone', 'az', 'failure_zone', 'fault_zone', 'zoneName'],
  egress: [
    'egress',
    'egressId',
    'egress_id',
    'egressGroup',
    'egress_name',
    'sharedEgress',
    'sharedEgressId',
    'shared_egress',
  ],
  address: ['address', 'url', 'endpoint', 'host', 'endpointAddress'],
  status: ['status', 'state', 'lifecycle'],
  healthy: ['healthy', 'health', 'isHealthy'],
  updatedAt: ['updatedAt', 'updated_at', 'lastUpdated', 'modifiedAt'],
  metadata: ['metadata', 'meta', 'tags', 'labels'],
  // 可选的目录侧角色归属：当目录把端点预先划分到主用/备用 roster 时使用。
  // 缺省（无此字段）表示端点可被任意角色的能力条件选中。
  roleAffinity: ['roles', 'role', 'roleAffinity', 'role_affinity', 'affinity', 'tier', 'position', 'kind', 'roster'],
});

const ROLE_KEY_ALIASES = /** @type {const} */ ({
  primary: ['primary', 'main', 'active', 'master', 'primaryRole', '主用', '主用角色'],
  backup: ['backup', 'standby', 'secondary', 'replica', 'failover', 'backupRole', '备用', '备用角色'],
});

const ZONE_TOKENS = new Set(['zone', 'zones', 'faultzone', 'failurezone', 'az', '故障区', '故障域']);
const EGRESS_TOKENS = new Set(['egress', 'egresses', 'sharedegress', 'shared_egress', '出口', '共享出口']);
const TRUTHY = new Set([true, 1, '1', 'true', 'yes', 'on', 'distinct', 'different', 'separate', 'separated', 'must-differ', '必须不同', '隔开']);

/**
 * @param {Record<string, unknown>} raw
 * @param {readonly string[]} keys
 * @returns {unknown}
 */
function pickField(raw, keys) {
  for (const key of keys) {
    if (raw[key] !== undefined && raw[key] !== null) return raw[key];
  }
  return undefined;
}

/**
 * 归一化目录条目上的可选角色归属（`role` / `roles` / `tier` 等）。
 * 识别不到任何主用/备用角色时返回 null，表示该端点不做角色限制。
 * @param {unknown} raw
 * @returns {Array<'primary'|'backup'> | null}
 */
function normalizeEntryRoleAffinity(raw) {
  if (raw === undefined || raw === null) return null;
  /** @type {unknown[]} */
  const tokens = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，、\s]+/) : [raw];
  /** @type {Array<'primary'|'backup'>} */
  const roles = [];
  for (const token of tokens) {
    if (token === undefined || token === null) continue;
    const canonical = canonicalRoleKey(String(token));
    if (canonical && !roles.includes(canonical)) roles.push(canonical);
  }
  return roles.length > 0 ? roles : null;
}

/** @param {unknown} value */
function asStringArray(value) {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter((item) => item.length > 0);
  }
  if (typeof value === 'object') {
    // 兼容 { "cap.a": true, "cap.b": true } 形式的能力集合
    return Object.entries(/** @type {Record<string, unknown>} */ (value))
      .filter(([, enabled]) => enabled === true || enabled === undefined)
      .map(([key]) => key.trim())
      .filter((key) => key.length > 0);
  }
  return [String(value).trim()].filter((item) => item.length > 0);
}

function catalogInvalid(message, details = {}) {
  return new DiscoveryError(ErrorCodes.CATALOG_INVALID, message, details);
}

function requestInvalid(message, details = {}) {
  return new DiscoveryError(ErrorCodes.REQUEST_INVALID, message, details);
}

/**
 * 规范化单条目录端点。
 * @param {unknown} raw
 * @param {number} index
 * @returns {import('./select.js').NormalizedEndpoint}
 */
export function normalizeEndpoint(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw catalogInvalid(`目录第 ${index + 1} 条条目必须是对象`, { index, raw });
  }
  const record = /** @type {Record<string, unknown>} */ (raw);

  const id = pickField(record, ENTRY_FIELD_ALIASES.id);
  if (id === undefined || String(id).trim() === '') {
    throw catalogInvalid(`目录第 ${index + 1} 条条目缺少端点 id`, { index });
  }

  const service = pickField(record, ENTRY_FIELD_ALIASES.service);
  if (service === undefined || String(service).trim() === '') {
    throw catalogInvalid(`端点 ${String(id)} 缺少服务字段 service`, { index, endpointId: String(id) });
  }

  const capabilities = [...new Set(asStringArray(pickField(record, ENTRY_FIELD_ALIASES.capabilities)))]
    .sort(compareText);

  const priorityRaw = pickField(record, ENTRY_FIELD_ALIASES.priority);
  const priority = priorityRaw === undefined ? Number.MAX_SAFE_INTEGER : Number(priorityRaw);
  if (!Number.isFinite(priority)) {
    throw catalogInvalid(`端点 ${String(id)} 的优先顺位 priority 必须是数字，收到 ${String(priorityRaw)}`, {
      index,
      endpointId: String(id),
    });
  }

  const zone = pickField(record, ENTRY_FIELD_ALIASES.zone);
  const egress = pickField(record, ENTRY_FIELD_ALIASES.egress);
  if (zone === undefined || String(zone).trim() === '') {
    throw catalogInvalid(`端点 ${String(id)} 缺少故障区字段 zone`, { index, endpointId: String(id) });
  }
  if (egress === undefined || String(egress).trim() === '') {
    throw catalogInvalid(`端点 ${String(id)} 缺少共享出口字段 egress`, { index, endpointId: String(id) });
  }

  const statusRaw = pickField(record, ENTRY_FIELD_ALIASES.status);
  const healthyRaw = pickField(record, ENTRY_FIELD_ALIASES.healthy);
  const roleAffinity = normalizeEntryRoleAffinity(pickField(record, ENTRY_FIELD_ALIASES.roleAffinity));

  /** @type {import('./select.js').NormalizedEndpoint} */
  const endpoint = {
    id: String(id).trim(),
    service: String(service).trim(),
    capabilities,
    priority,
    zone: String(zone).trim(),
    egress: String(egress).trim(),
    ...(roleAffinity ? { roleAffinity } : {}),
    ...(pickField(record, ENTRY_FIELD_ALIASES.address) !== undefined
      ? { address: String(pickField(record, ENTRY_FIELD_ALIASES.address)).trim() }
      : {}),
    ...(statusRaw !== undefined ? { status: String(statusRaw).trim() } : {}),
    ...(healthyRaw !== undefined ? { healthy: Boolean(healthyRaw) } : {}),
    ...(pickField(record, ENTRY_FIELD_ALIASES.updatedAt) !== undefined
      ? { updatedAt: String(pickField(record, ENTRY_FIELD_ALIASES.updatedAt)) }
      : {}),
    ...(pickField(record, ENTRY_FIELD_ALIASES.metadata) !== undefined
      ? { metadata: /** @type {Record<string, unknown>} */ (pickField(record, ENTRY_FIELD_ALIASES.metadata)) }
      : {}),
  };
  return endpoint;
}

/**
 * 规范化目录：接受端点数组，或 `{ entries | endpoints, version, updatedAt, source }`。
 * 输出按 id 排序的稳定快照并附带内容摘要 digest。
 * @param {unknown} rawCatalog
 * @returns {import('./select.js').NormalizedCatalog}
 */
export function normalizeCatalog(rawCatalog) {
  let entriesRaw;
  /** @type {string|null} */
  let version = null;
  /** @type {string|null} */
  let updatedAt = null;
  /** @type {string|null} */
  let source = null;

  if (Array.isArray(rawCatalog)) {
    entriesRaw = rawCatalog;
  } else if (rawCatalog && typeof rawCatalog === 'object') {
    const record = /** @type {Record<string, unknown>} */ (rawCatalog);
    entriesRaw = record.entries ?? record.endpoints ?? record.items;
    version = record.version === undefined || record.version === null ? null : String(record.version);
    updatedAt = record.updatedAt === undefined || record.updatedAt === null ? null : String(record.updatedAt);
    source = record.source === undefined || record.source === null ? null : String(record.source);
    // 已经是规范化快照时保留其 digest 无关的元数据；entries 仍重新规范化以幂等。
  } else {
    throw catalogInvalid('目录必须是端点数组或 { entries: [...] } 对象', { receivedType: typeof rawCatalog });
  }

  if (!Array.isArray(entriesRaw)) {
    throw catalogInvalid('目录缺少 entries 数组（或直接传入端点数组）', {});
  }

  const entries = entriesRaw.map((raw, index) => normalizeEndpoint(raw, index));
  entries.sort((a, b) => compareText(a.id, b.id));

  const availableCount = entries.filter(isEndpointAvailable).length;
  const digest = sha256Hex({ entries });

  return { version, updatedAt, source, entries, entryCount: entries.length, availableCount, digest };
}

const UNAVAILABLE_STATUSES = new Set([
  'disabled',
  'inactive',
  'retired',
  'removed',
  'deleted',
  'offline',
  'down',
  'unhealthy',
  'unavailable',
  'suspended',
]);

/**
 * 端点是否可参与选择：默认可用；显式停用/退役/不健康的条目被排除。
 * @param {import('./select.js').NormalizedEndpoint} endpoint
 * @returns {boolean}
 */
export function isEndpointAvailable(endpoint) {
  if (endpoint.healthy === false) return false;
  if (typeof endpoint.status === 'string' && UNAVAILABLE_STATUSES.has(endpoint.status.toLowerCase())) {
    return false;
  }
  return true;
}

/**
 * 把能力条件的多种写法收敛为 `{ all, any, none }`。
 * - 字符串/字符串数组 => `all`（必须全部具备）
 * - 对象 => `{ all, any, none }`，支持 required/anyOf/forbidden 等别名
 * @param {unknown} raw
 * @returns {import('./select.js').CapabilityCondition}
 */
export function normalizeCapabilityCondition(raw) {
  if (raw === undefined || raw === null) {
    return { all: [], any: [], none: [] };
  }
  if (typeof raw === 'string' || Array.isArray(raw)) {
    return { all: asStringArray(raw), any: [], none: [] };
  }
  if (typeof raw === 'object') {
    const record = /** @type {Record<string, unknown>} */ (raw);
    return {
      all: asStringArray(record.all ?? record.required ?? record.mustHave ?? record.requiredCapabilities),
      any: asStringArray(record.any ?? record.anyOf ?? record.atLeastOne ?? record.preferAny),
      none: asStringArray(record.none ?? record.forbidden ?? record.mustNotHave ?? record.exclude),
    };
  }
  throw requestInvalid('能力条件必须是字符串、字符串数组或 { all, any, none } 对象', { received: raw });
}

/** @param {unknown} raw */
function normalizeServiceScope(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  return asStringArray(raw);
}

/**
 * 把隔开维度名归一化为 `zone` / `egress`，无法识别返回 null。
 * @param {string} token
 * @returns {'zone'|'egress'|null}
 */
function canonicalDimension(token) {
  const normalized = String(token).toLowerCase().replace(/[\s_-]/g, '');
  if (normalized === 'zone' || normalized === 'zones' || ZONE_TOKENS.has(normalized) || token === '故障区') {
    return 'zone';
  }
  if (normalized === 'egress' || normalized === 'egresses' || EGRESS_TOKENS.has(normalized) || token === '共享出口') {
    return 'egress';
  }
  return null;
}

/**
 * 解析单个隔开开关值：true / 'distinct' / { distinct: true } 均视为开启。
 * @param {unknown} value
 * @returns {boolean}
 */
function coerceSeparationEnabled(value) {
  if (value === undefined) return true;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return TRUTHY.has(value.trim().toLowerCase());
  if (typeof value === 'object') {
    const record = /** @type {Record<string, unknown>} */ (value);
    if ('distinct' in record) return Boolean(record.distinct);
    if ('different' in record) return Boolean(record.different);
    if ('required' in record) return Boolean(record.required);
    return true;
  }
  return Boolean(value);
}

/**
 * 规范化隔开约束。支持：
 * - `true/false`：true 表示故障区与出口都必须不同
 * - `['zone']` / `['zone','egress']` / `['故障区','共享出口']`
 * - `{ zone: true, egress: true }`（也接受 zones/故障区 等键与 'distinct' 等值）
 * @param {unknown} raw
 * @returns {import('./select.js').SeparationPolicy}
 */
export function normalizeSeparation(raw) {
  /** @type {import('./select.js').SeparationPolicy} */
  const policy = { zone: false, egress: false, distinctEndpoints: true };

  const applyEntry = (token, value) => {
    const dimension = canonicalDimension(token);
    if (!dimension) {
      throw requestInvalid(`无法识别的隔开维度「${String(token)}」，仅支持 zone（故障区）与 egress（共享出口）`, { token });
    }
    policy[dimension] = coerceSeparationEnabled(value);
  };

  if (raw === undefined || raw === null) {
    return policy;
  }
  if (typeof raw === 'boolean') {
    policy.zone = raw;
    policy.egress = raw;
    return policy;
  }
  if (typeof raw === 'string') {
    applyEntry(raw, true);
    return policy;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        applyEntry(item, true);
      } else if (item && typeof item === 'object') {
        const record = /** @type {Record<string, unknown>} */ (item);
        for (const [key, value] of Object.entries(record)) applyEntry(key, value);
      } else {
        throw requestInvalid('隔开约束数组的每一项必须是维度字符串或 { 维度: 开关 } 对象', { item });
      }
    }
    return policy;
  }
  if (typeof raw === 'object') {
    const record = /** @type {Record<string, unknown>} */ (raw);
    for (const [key, value] of Object.entries(record)) {
      const normalizedKey = key.toLowerCase().replace(/[\s_-]/g, '');
      // 主备端点互异是强制硬约束，不接受关闭；遇到该键直接识别并跳过。
      if (normalizedKey === 'distinctendpoints' || normalizedKey === 'endpoints') continue;
      const dimension = canonicalDimension(key);
      if (!dimension) {
        throw requestInvalid(`无法识别的隔开约束键「${key}」，仅支持 zone（故障区）与 egress（共享出口）`, { key });
      }
      policy[dimension] = coerceSeparationEnabled(value);
    }
    return policy;
  }
  throw requestInvalid('隔开约束 separation 必须是布尔值、字符串数组或 { zone, egress } 对象', { received: raw });
}

/**
 * @param {unknown} rawRole
 * @param {'primary'|'backup'} canonicalRole
 * @returns {import('./select.js').NormalizedRole}
 */
function normalizeRole(rawRole, canonicalRole) {
  if (rawRole === undefined || rawRole === null) {
    throw requestInvalid(`缺少角色「${canonicalRole === 'primary' ? 'primary（主用）' : 'backup（备用）'}」的能力条件`);
  }
  if (typeof rawRole === 'string' || Array.isArray(rawRole)) {
    return { role: canonicalRole, condition: normalizeCapabilityCondition(rawRole), service: null };
  }
  if (typeof rawRole !== 'object') {
    throw requestInvalid(`角色 ${canonicalRole} 的定义必须是能力条件或对象`, { role: canonicalRole });
  }
  const record = /** @type {Record<string, unknown>} */ (rawRole);
  const conditionSource = record.capabilities ?? record.requiredCapabilities ?? record.caps ?? record.conditions ?? record.require;
  return {
    role: canonicalRole,
    condition: normalizeCapabilityCondition(conditionSource),
    service: normalizeServiceScope(record.service ?? record.services ?? record.serviceName),
    ...(record.label !== undefined ? { label: String(record.label) } : {}),
  };
}

/**
 * 把任意等价写法的请求规范化为内部模型。
 * @param {unknown} rawRequest
 * @returns {import('./select.js').NormalizedRequest}
 */
export function normalizeRequest(rawRequest) {
  if (!rawRequest || typeof rawRequest !== 'object' || Array.isArray(rawRequest)) {
    throw requestInvalid('请求必须是对象，包含 roles.primary 与 roles.backup 的能力条件', { received: rawRequest });
  }
  const record = /** @type {Record<string, unknown>} */ (rawRequest);

  /** @type {Record<'primary'|'backup', unknown>} */
  const roleSources = { primary: undefined, backup: undefined };

  const rolesField = record.roles ?? record.roleConditions ?? record.participants;
  if (Array.isArray(rolesField)) {
    for (const item of rolesField) {
      if (!item || typeof item !== 'object') continue;
      const roleRecord = /** @type {Record<string, unknown>} */ (item);
      const roleKey = String(roleRecord.role ?? roleRecord.name ?? roleRecord.kind ?? '').trim();
      const canonical = canonicalRoleKey(roleKey);
      if (!canonical) {
        throw requestInvalid(`roles 数组中的角色名无法识别：${roleKey}`, { role: roleKey });
      }
      // 角色条件可能平铺在条目上，也可能在 condition/capabilities 字段里。
      roleSources[canonical] = roleRecord.condition ?? roleRecord.capabilities ?? roleRecord;
    }
  } else if (rolesField && typeof rolesField === 'object') {
    for (const [key, value] of Object.entries(/** @type {Record<string, unknown>} */ (rolesField))) {
      const canonical = canonicalRoleKey(key);
      if (canonical) roleSources[canonical] = value;
    }
  }

  // 顶层简写：{ primary: { capabilities: [...] }, backup: { ... } }
  for (const canonical of ['primary', 'backup'] /** @type {const} */) {
    if (roleSources[canonical] === undefined && record[canonical] !== undefined) {
      roleSources[canonical] = record[canonical];
    }
    const aliases = ROLE_KEY_ALIASES[canonical];
    if (roleSources[canonical] === undefined) {
      for (const alias of aliases) {
        if (record[alias] !== undefined) {
          roleSources[canonical] = record[alias];
          break;
        }
      }
    }
  }

  if (roleSources.primary === undefined) {
    throw requestInvalid('请求缺少主用角色条件：请提供 roles.primary（或顶层 primary）', {});
  }
  if (roleSources.backup === undefined) {
    throw requestInvalid('请求缺少备用角色条件：请提供 roles.backup（或顶层 backup）', {});
  }

  const primary = normalizeRole(roleSources.primary, 'primary');
  const backup = normalizeRole(roleSources.backup, 'backup');

  /** @type {Array<'primary'|'backup'>} */
  let roleOrder = ['primary', 'backup'];
  if (Array.isArray(record.roleOrder)) {
    const mapped = record.roleOrder.map((item) => canonicalRoleKey(String(item)));
    if (mapped.some((item) => item === null)) {
      throw requestInvalid('roleOrder 只能包含 primary / backup（或主用 / 备用）', { roleOrder: record.roleOrder });
    }
    const order = /** @type {Array<'primary'|'backup'>} */ (mapped);
    if (!order.includes('primary') || !order.includes('backup')) {
      throw requestInvalid('roleOrder 必须同时包含 primary 与 backup', { roleOrder: record.roleOrder });
    }
    roleOrder = order.length === 2 ? order : ['primary', 'backup'];
  }

  const separation = normalizeSeparation(record.separation ?? record.antiAffinity ?? record.anti_affinity ?? record.isolation ?? record.mustSeparate);
  const topService = normalizeServiceScope(record.service ?? record.services ?? record.serviceName);

  const maxAlternativesRaw = record.maxAlternatives ?? record.alternatives ?? 5;
  const maxAlternatives = Number(maxAlternativesRaw);
  if (!Number.isFinite(maxAlternatives) || maxAlternatives < 0) {
    throw requestInvalid('maxAlternatives 必须是非负数字', { maxAlternativesRaw });
  }

  return {
    ...(record.requestId !== undefined ? { requestId: String(record.requestId) } : {}),
    ...(record.catalogVersion !== undefined ? { catalogVersion: String(record.catalogVersion) } : {}),
    service: topService,
    roles: { primary, backup },
    roleOrder,
    separation,
    maxAlternatives: Math.min(Math.floor(maxAlternatives), 50),
  };
}

/** @param {string} key */
function canonicalRoleKey(key) {
  const normalized = key.toLowerCase().replace(/[\s_-]/g, '');
  if (ROLE_KEY_ALIASES.primary.some((alias) => alias.toLowerCase().replace(/[\s_-]/g, '') === normalized) || key === '主用') {
    return 'primary';
  }
  if (ROLE_KEY_ALIASES.backup.some((alias) => alias.toLowerCase().replace(/[\s_-]/g, '') === normalized) || key === '备用') {
    return 'backup';
  }
  return null;
}
