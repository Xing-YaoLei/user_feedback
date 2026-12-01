/**
 * 组件注册表（数据适配器）。
 *
 * - Registry：抽象接口，按 name + 精确 version 取组件
 * - MemoryRegistry：进程内适配器，测试与编程式使用
 * - OverlayRegistry：在父注册表之上叠加本次组装的内联根组件
 * - normalizeRegistry：把数组 / 键值映射 / Registry 统一成 Registry
 */

import { AssemblyError, CODES } from './errors.js';
import { normalizeComponent, componentKey } from './schema.js';

export class Registry {
  /** @returns {import('./schema.js').Component} */
  get(/* name, version */) {
    throw new AssemblyError(CODES.COMPONENT_NOT_FOUND, 'Registry 未实现 get()');
  }

  getByKey(key) {
    const at = key.lastIndexOf('@');
    if (at <= 0) {
      throw new AssemblyError(CODES.INVALID_COMPONENT, `非法组件实例键 "${key}"，应为 name@version`);
    }
    return this.get(key.slice(0, at), key.slice(at + 1));
  }

  has(name, version) {
    try {
      this.get(name, version);
      return true;
    } catch (error) {
      if (error instanceof AssemblyError && error.code === CODES.COMPONENT_NOT_FOUND) return false;
      throw error;
    }
  }

  /** @returns {object[]} */
  list() {
    return [];
  }
}

export class MemoryRegistry extends Registry {
  /**
   * @param {object[]} [components] 组件定义数组
   */
  constructor(components = []) {
    super();
    /** @type {Map<string, object>} */
    this._byKey = new Map();
    for (const component of components) this.register(component);
  }

  /**
   * 注册一个组件定义（会先规范化）。同 name@version 重复注册以新定义覆盖。
   * @returns {object} 规范化后的组件
   */
  register(component, options = {}) {
    const canonical = normalizeComponent(component, options.location);
    this._byKey.set(componentKey(canonical), canonical);
    return canonical;
  }

  get(name, version) {
    const key = `${name}@${version}`;
    const component = this._byKey.get(key);
    if (!component) {
      throw new AssemblyError(
        CODES.COMPONENT_NOT_FOUND,
        `注册表中找不到组件 ${key}（请确认 dependencies 中的 name/version 与注册数据一致）`,
        { target: { name, version } },
      );
    }
    return component;
  }

  list() {
    return [...this._byKey.values()];
  }

  size() {
    return this._byKey.size;
  }
}

/**
 * 叠加层注册表：优先返回 overlay 中的组件（例如本次 assemble 传入的内联根），
 * 未命中时回退到父注册表。这样依赖环指回内联根时也能解析到它自己。
 */
export class OverlayRegistry extends Registry {
  constructor(parent, extras = []) {
    super();
    this.parent = parent instanceof Registry ? parent : new MemoryRegistry(parent);
    this.overlay = new MemoryRegistry(extras);
  }

  register(component) {
    return this.overlay.register(component);
  }

  get(name, version) {
    try {
      return this.overlay.get(name, version);
    } catch (error) {
      if (error instanceof AssemblyError && error.code === CODES.COMPONENT_NOT_FOUND) {
        return this.parent.get(name, version);
      }
      throw error;
    }
  }

  list() {
    const overlayKeys = new Set(this.overlay.list().map(componentKey));
    return [
      ...this.overlay.list(),
      ...this.parent.list().filter((component) => !overlayKeys.has(componentKey(component))),
    ];
  }
}

export function isRegistryLike(value) {
  return Boolean(value) && typeof value === 'object'
    && typeof value.get === 'function' && typeof value.list === 'function';
}

/**
 * 把多种注册表入参归一为 Registry：
 * - Registry 实例原样返回
 * - 组件数组 -> MemoryRegistry
 * - `{ 'name@version': componentOrItems }` 映射 -> MemoryRegistry
 * - `{ components: [...] }` -> MemoryRegistry
 * - null/undefined -> 空 MemoryRegistry
 */
export function normalizeRegistry(input) {
  if (input == null) return new MemoryRegistry();
  if (isRegistryLike(input)) return input;
  if (Array.isArray(input)) return new MemoryRegistry(input);
  if (typeof input === 'object') {
    if (Array.isArray(input.components)) return new MemoryRegistry(input.components);

    const registry = new MemoryRegistry();
    for (const [key, value] of Object.entries(input)) {
      if (value && typeof value === 'object' && !Array.isArray(value) && (value.name || value.id)) {
        registry.register(value);
      } else if (key.includes('@')) {
        const at = key.lastIndexOf('@');
        const name = key.slice(0, at);
        const version = key.slice(at + 1);
        registry.register({ name, version, ...(value && typeof value === 'object' ? value : { value }) });
      } else {
        throw new AssemblyError(
          CODES.INVALID_COMPONENT,
          `无法把注册表映射键 "${key}" 识别为 name@version，且值中缺少 name`,
          { key, value: String(value) },
        );
      }
    }
    return registry;
  }
  throw new AssemblyError(CODES.INVALID_COMPONENT, '无法识别的组件注册表输入');
}

/** 判断第二个位置参数是否是“组件键值映射”形态的注册表。 */
export function looksLikeRegistryMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || isRegistryLike(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.some((key) => key.includes('@'));
}
