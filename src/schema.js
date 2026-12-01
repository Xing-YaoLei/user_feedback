/**
 * 组件 Schema、版本化引用解析与“定义位置”工具。
 *
 * 组件的标准形态：
 * {
 *   name: 'team/db',            // 组件标识（不含版本）
 *   version: '2.1.0',           // 精确版本
 *   location: 'components/db.json', // 可选：定义位置，用于诊断
 *   private: { timeout: 8000 }, // 私有项：仅本组件内的引用可解析
 *   public:  { pool: {...} },   // 公开项：调用方只能经显式别名访问这里的键
 *   dependencies: {            // 本地别名 -> 目标版本
 *     db: 'infra/config-db@2.1.0',
 *     api: { name: 'team/api-client', version: '1.4.0' }
 *   }
 * }
 */

import { AssemblyError, CODES } from './errors.js';

const PUBLIC_ALIASES = ['public', 'exports', 'published', 'publicItems'];
const PRIVATE_ALIASES = ['private', 'internal', 'hidden', 'privateItems'];
const DEP_ALIASES = ['dependencies', 'imports', 'deps'];

function pickMap(input, keys, nestedKey) {
  for (const key of keys) {
    const value = input[key];
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  }
  const nested = input[nestedKey];
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    for (const key of keys) {
      const value = nested[key];
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    }
  }
  return {};
}

/**
 * 把任意宽容形态的组件定义规范化为标准形态。
 * 不会丢弃原始字段（返回值展开了 input），只补齐标准键。
 *
 * @param {Record<string, unknown>} input
 * @param {string} [fallbackLocation] 当组件未自带 location 时使用（通常是文件路径）
 * @returns {Record<string, any>}
 */
export function normalizeComponent(input, fallbackLocation) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new AssemblyError(CODES.INVALID_COMPONENT, '组件定义必须是对象', { received: describe(input) });
  }

  const name = typeof input.name === 'string' ? input.name
    : typeof input.id === 'string' ? input.id
      : typeof input.component === 'string' ? input.component : undefined;
  const version = typeof input.version === 'string' ? input.version
    : typeof input.ver === 'string' ? input.ver : undefined;

  if (!name || !version) {
    throw new AssemblyError(
      CODES.INVALID_COMPONENT,
      '组件必须包含字符串类型的 name 与 version（或 id / ver 别名）',
      { received: JSON.parse(safeStringify(input)) },
    );
  }

  // 显式给出的映射字段若不是对象（数组、字符串等），直接判为定义非法，
  // 不能被宽容回退成空映射而掩盖错误。
  const mapGroups = [
    ['private', PRIVATE_ALIASES],
    ['public', PUBLIC_ALIASES],
    ['dependencies', DEP_ALIASES],
  ];
  for (const [canonicalField, aliases] of mapGroups) {
    for (const key of aliases) {
      if (key in input) {
        const value = input[key];
        if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
          throw new AssemblyError(
            CODES.INVALID_COMPONENT,
            `组件 ${name}@${version} 的 ${key}（${canonicalField}）必须是“键 -> 项”的对象映射，收到 ${describe(value)}`,
            { component: { name, version }, field: key, received: describe(value) },
          );
        }
      }
    }
  }

  const privateItems = pickMap(input, PRIVATE_ALIASES, 'items');
  const publicItems = pickMap(input, PUBLIC_ALIASES, 'items');
  const dependencies = pickMap(input, DEP_ALIASES, 'items');
  const location = typeof input.location === 'string' ? input.location
    : typeof input.source === 'string' ? input.source
      : fallbackLocation;

  const canonical = {
    ...input,
    name,
    version,
    private: privateItems,
    public: publicItems,
    dependencies,
  };
  if (location) canonical.location = location;

  for (const [field, value] of [['private', canonical.private], ['public', canonical.public], ['dependencies', canonical.dependencies]]) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new AssemblyError(
        CODES.INVALID_COMPONENT,
        `组件 ${name}@${version} 的 ${field} 必须是“键 -> 项”的对象映射`,
        { component: refOf(canonical) },
      );
    }
  }
  return canonical;
}

function safeStringify(value) {
  try { return JSON.stringify(value); } catch { return String(value); }
}

/** `name@version` 复合键；同一组件的不同版本是不同实例。 */
export function componentKey(component) {
  if (!component || typeof component.name !== 'string' || typeof component.version !== 'string') {
    throw new AssemblyError(CODES.INVALID_COMPONENT, '无法为缺少 name/version 的组件生成实例键');
  }
  return `${component.name}@${component.version}`;
}

/** 用于诊断输出的组件引用（含定义位置）。 */
export function refOf(component) {
  const ref = { name: component.name, version: component.version };
  if (component.location) ref.location = component.location;
  if (component.title) ref.title = component.title;
  return ref;
}

/**
 * 解析依赖声明：
 * - 字符串：`"@scope/name@1.2.0"` 或 `"team/db@2.1.0"`（以最后一个 `@` 分隔版本）
 * - 对象：`{ name, version }`
 *
 * @param {string|{name:string,version:string}} raw
 * @param {{alias?:string, declaredIn?:object}} [context]
 */
export function parseVersionedRef(raw, context = {}) {
  const { alias = '<root>', declaredIn } = context;
  const declaredAt = declaredIn ? refOf(declaredIn) : undefined;

  if (typeof raw === 'string') {
    const at = raw.lastIndexOf('@');
    if (at <= 0 || at === raw.length - 1) {
      throw new AssemblyError(
        CODES.INVALID_COMPONENT,
        `本地别名 "${alias}" 的版本化依赖 "${raw}" 无法解析，应为 "name@version" 形式（作用域名如 @scope/name@1.0.0）`,
        { importAlias: alias, declaredIn: declaredAt, raw },
      );
    }
    return { name: raw.slice(0, at), version: raw.slice(at + 1) };
  }

  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const name = typeof raw.name === 'string' ? raw.name : raw.id;
    const version = raw.version ?? raw.ver;
    if (typeof name !== 'string' || (typeof version !== 'string' && typeof version !== 'number')) {
      throw new AssemblyError(
        CODES.INVALID_COMPONENT,
        `别名 "${alias}" 的依赖对象必须包含 name 与 version`,
        { importAlias: alias, declaredIn: declaredAt, raw },
      );
    }
    return { name, version: String(version) };
  }

  throw new AssemblyError(
    CODES.INVALID_COMPONENT,
    `本地别名 "${alias}" 的依赖声明类型无效（应为 "name@version" 字符串或 { name, version } 对象）`,
    { importAlias: alias, declaredIn: declaredAt, raw: describe(raw) },
  );
}

function escapeJsonPointerToken(token) {
  return String(token).replaceAll('~', '~0').replaceAll('/', '~1');
}

/**
 * 生成某个项的“定义位置”描述，例如
 * `examples/components/infra-db.json#/private/timeout`。
 * 组件没有 location 时返回的对象不含 location 字段（诊断中仍给出 name@version 与键）。
 *
 * @param {object} component 组件定义
 * @param {string} key 项的键名
 * @param {'private'|'public'|'unknown'} [visibility] 项的可见性
 */
export function itemDefinition(component, key, visibility = 'unknown') {
  const definition = {
    component: refOf(component),
    visibility,
    key,
  };
  if (component.location) {
    definition.location = `${component.location}#/${visibility}/${escapeJsonPointerToken(key)}`;
  }
  return definition;
}

function describe(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  try { return JSON.stringify(value); } catch { return String(value); }
}
