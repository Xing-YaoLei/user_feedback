/**
 * 依赖图分析：在求值之前遍历从根可达的全部“本地别名 -> 版本化组件”边，
 * 负责两件事：
 *  1. 校验每个声明的目标版本都存在（缺失时带上导入别名与声明位置）；
 *  2. 检测跨组件引用环，输出环上每一条边的别名、声明方与目标的定义位置。
 *
 * 注意：别名是每个组件自己的局部命名空间，同名别名在不同组件中含义不同，
 * 因此诊断以“边”为单位记录 alias + from/to 组件引用（含 location）。
 */

import { AssemblyError, CODES } from './errors.js';
import { componentKey, refOf, parseVersionedRef, normalizeComponent } from './schema.js';

function keyText(ref) {
  return `${ref.name}@${ref.version}`;
}

function buildCycleError(cycleEdges) {
  const edges = cycleEdges.map((edge) => ({
    alias: edge.alias,
    from: edge.from,
    to: edge.to,
  }));
  const aliases = cycleEdges.map((edge) => edge.alias);
  const aliasDetails = edges.map((edge) => ({
    alias: edge.alias,
    declaredIn: edge.from,
    target: edge.to,
  }));
  const locations = [...new Set(
    cycleEdges.flatMap((edge) => [edge.from.location, edge.to.location].filter(Boolean)),
  )];

  const chain = cycleEdges
    .map((edge) => `别名 "${edge.alias}"：${keyText(edge.from)} → ${keyText(edge.to)}`)
    .join('；');

  return new AssemblyError(
    CODES.CYCLE_DETECTED,
    `检测到跨组件引用环（共 ${cycleEdges.length} 条别名边）：${chain}`,
    {
      code: CODES.CYCLE_DETECTED,
      // 题面要求：涉及的导入别名
      aliases,
      // 题面要求：定义位置（去重后的文件/来源位置）
      locations,
      cycle: {
        edges,
        aliases,
        aliasDetails,
        locations,
      },
    },
  );
}

/**
 * @param {object} rootInput 根组件定义（或已规范化组件）
 * @param {import('./registry.js').Registry} registry
 * @returns {{ nodes: object[], edges: object[], rawEdges: object[] }}
 */
export function analyzeGraph(rootInput, registry) {
  const root = normalizeComponent(rootInput);
  /** @type {Map<string, {key:string, component:object, aliases:Map<string,string>}>} */
  const nodes = new Map();
  /** @type {Array<{alias:string, fromKey:string, toKey:string, from:object, to:object}>} */
  const rawEdges = [];
  /** DFS 当前路径上的边，用于截取环。 */
  const trail = [];
  /** key -> 1=访问中 2=完成 */
  const state = new Map();

  const visit = (component) => {
    const key = componentKey(component);
    if (nodes.has(key)) return;
    nodes.set(key, { key, component, aliases: new Map() });
    state.set(key, 1);

    for (const [alias, rawDep] of Object.entries(component.dependencies ?? {})) {
      const depRef = parseVersionedRef(rawDep, { alias, declaredIn: component });

      let target;
      try {
        target = registry.get(depRef.name, depRef.version);
      } catch (error) {
        if (error instanceof AssemblyError && error.code === CODES.COMPONENT_NOT_FOUND) {
          throw new AssemblyError(
            CODES.COMPONENT_NOT_FOUND,
            `组件 ${keyText(refOf(component))} 通过本地别名 "${alias}" 声明的依赖 ${depRef.name}@${depRef.version} 不存在`,
            {
              importAlias: alias,
              declaredIn: refOf(component),
              target: depRef,
              ...(error.details && typeof error.details === 'object' ? error.details : {}),
            },
          );
        }
        throw error;
      }

      const toKey = componentKey(target);
      const edge = {
        alias,
        fromKey: key,
        toKey,
        from: refOf(component),
        to: refOf(target),
      };
      rawEdges.push(edge);
      trail.push(edge);
      nodes.get(key).aliases.set(alias, toKey);

      if (state.get(toKey) === 1) {
        // 回边：在当前 DFS 路径上找到环的起点（第一条从被重入节点出发的边）
        const start = trail.findIndex((candidate) => candidate.fromKey === toKey);
        const cycleEdges = trail.slice(start >= 0 ? start : 0);
        throw buildCycleError(cycleEdges);
      }

      if (!nodes.has(toKey)) visit(target);
      trail.pop();
    }

    state.set(key, 2);
  };

  visit(root);

  return {
    nodes: [...nodes.values()].map((node) => ({
      key: node.key,
      ...refOf(node.component),
      aliases: Object.fromEntries(node.aliases),
    })),
    edges: rawEdges.map((edge) => ({ alias: edge.alias, from: edge.from, to: edge.to })),
    rawEdges,
  };
}
