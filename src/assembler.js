/**
 * 配置包组装器门面。
 *
 * 典型用法：
 *
 * ```js
 * import { assemble, MemoryRegistry } from './src/index.js';
 *
 * const result = assemble(rootComponent, [apiComponent, dbComponent]);
 * console.log(result.values);
 * ```
 *
 * 失败时抛 AssemblyError（结构化 details 含别名与定义位置）；
 * 不希望抛异常时使用 assembleSafe()，它返回 `{ ok: false, error }`。
 */

import { AssemblyError, CODES } from './errors.js';
import {
  Registry,
  MemoryRegistry,
  OverlayRegistry,
  normalizeRegistry,
  isRegistryLike,
  looksLikeRegistryMap,
} from './registry.js';
import { analyzeGraph } from './graph.js';
import { Evaluator } from './evaluator.js';
import { normalizeComponent, componentKey, refOf, parseVersionedRef } from './schema.js';

export const ENGINE_NAME = 'config-pack-assembler';
export const ENGINE_VERSION = '1.0.0';

const defaultNow = () => new Date();

/**
 * 创建一个绑定注册表与时钟的组装器实例（可复用）。
 * @param {object} [options]
 * @param {Registry|object|Array<object>} [options.registry] 注册表适配器/组件数组/映射
 * @param {() => Date|number|string} [options.now] 可控时钟，返回 Date 或可被 Date 构造的值
 * @param {boolean} [options.validateGraph=true] 求值前是否做依赖图校验与环检测
 */
export function createAssembler(options = {}) {
  const registry = normalizeRegistry(options.registry);
  const now = typeof options.now === 'function' ? options.now : defaultNow;
  const validateGraphDefault = options.validateGraph !== false;

  /**
   * 把根输入归一为 `{ component, inline }`。
   * - 组件对象（含 private/public/dependencies 等字段）视为内联根
   * - `"name@version"` 或 `{ name, version }` 从注册表解析
   */
  function resolveRoot(rootInput) {
    if (rootInput === null || rootInput === undefined) {
      throw new AssemblyError(CODES.INVALID_COMPONENT, 'assemble 需要一个根组件定义或 "name@version" 引用');
    }

    if (typeof rootInput === 'string') {
      const ref = parseVersionedRef(rootInput, { alias: '<root>' });
      return { component: registry.get(ref.name, ref.version), inline: false };
    }

    if (typeof rootInput === 'object') {
      const descriptorKeys = ['public', 'private', 'dependencies', 'imports', 'deps', 'exports', 'internal', 'items'];
      const looksDescriptor = descriptorKeys.some((key) => key in rootInput);
      if (looksDescriptor) {
        return { component: normalizeComponent(rootInput), inline: true };
      }
      if (typeof rootInput.name === 'string' && typeof rootInput.version === 'string') {
        return { component: registry.get(rootInput.name, rootInput.version), inline: false };
      }
      throw new AssemblyError(
        CODES.INVALID_COMPONENT,
        '无法识别的根组件输入：请传入组件对象、"name@version" 字符串或 { name, version } 引用',
        { receivedKeys: Object.keys(rootInput) },
      );
    }

    throw new AssemblyError(CODES.INVALID_COMPONENT, `不支持的根组件输入类型 ${typeof rootInput}`);
  }

  /**
   * 组装根配置包。
   * @returns {{
   *   ok: true, root: object, values: Record<string, unknown>,
   *   graph: { nodes: object[], edges: object[] } | null,
   *   stats: object, meta: object
   * }}
   */
  function assemble(rootInput, runOptions = {}) {
    const shouldValidateGraph = runOptions.validateGraph ?? validateGraphDefault;
    const { component: root, inline } = resolveRoot(rootInput);

    // 内联根叠加进本次运行的注册表，使依赖环回指根时可解析。
    const runRegistry = inline ? new OverlayRegistry(registry, [root]) : registry;

    let graph = null;
    if (shouldValidateGraph) {
      graph = analyzeGraph(root, runRegistry);
    }

    const evaluator = new Evaluator(runRegistry);
    let values;
    try {
      values = evaluator.evaluateRoot(root);
    } catch (error) {
      if (error instanceof AssemblyError) throw error;
      throw new AssemblyError(
        CODES.ASSEMBLY_FAILED,
        `组装组件 ${componentKey(root)} 时求值失败：${error?.message ?? String(error)}`,
        { cause: error?.message ?? String(error) },
      );
    }

    return {
      ok: true,
      root: refOf(root),
      values,
      graph: graph ? { nodes: graph.nodes, edges: graph.edges } : null,
      stats: {
        ...evaluator.stats,
        graphNodes: graph ? graph.nodes.length : undefined,
        graphEdges: graph ? graph.edges.length : undefined,
      },
      meta: {
        engine: ENGINE_NAME,
        engineVersion: ENGINE_VERSION,
        assembledAt: new Date(now()).toISOString(),
      },
    };
  }

  /** 只做根可达图分析（缺失依赖 / 环），不执行项求值。 */
  function analyze(rootInput) {
    const { component: root, inline } = resolveRoot(rootInput);
    const runRegistry = inline ? new OverlayRegistry(registry, [root]) : registry;
    return analyzeGraph(root, runRegistry);
  }

  return { assemble, analyze, registry, now };
}

/**
 * 便捷组装入口，支持两种调用：
 *
 * ```js
 * assemble(rootComponent, [componentA, componentB]);
 * assemble(rootRef, { registry: new MemoryRegistry([...]), now: fixedClock });
 * assemble(rootComponent, registryInstance);
 * assemble(rootComponent, { 'team/db@1.0.0': dbComponent });
 * ```
 */
export function assemble(root, registryOrOptions = {}, maybeOptions = {}) {
  let registryInput;
  let options;

  if (isRegistryLike(registryOrOptions)
      || Array.isArray(registryOrOptions)
      || looksLikeRegistryMap(registryOrOptions)) {
    registryInput = registryOrOptions;
    options = maybeOptions;
  } else {
    options = registryOrOptions ?? {};
    registryInput = options.registry;
  }

  const assembler = createAssembler({
    registry: registryInput,
    now: options.now,
    validateGraph: options.validateGraph,
  });
  return assembler.assemble(root, options);
}

/** `assemble` 的不抛异常版本：成功返回组装结果（含 ok:true），失败返回 { ok:false, error }。 */
export function assembleSafe(root, registryOrOptions = {}, maybeOptions = {}) {
  try {
    return assemble(root, registryOrOptions, maybeOptions);
  } catch (error) {
    if (error instanceof AssemblyError) {
      return { ok: false, error: error.toJSON() };
    }
    return {
      ok: false,
      error: {
        name: 'Error',
        code: CODES.ASSEMBLY_FAILED,
        message: error?.message ?? String(error),
        details: {},
      },
    };
  }
}

// 便于以命名空间方式使用
export const assemblerApi = {
  createAssembler,
  assemble,
  assembleSafe,
  Registry,
  MemoryRegistry,
  OverlayRegistry,
  normalizeRegistry,
};

export default assemblerApi;
