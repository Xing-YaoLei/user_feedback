/**
 * 引用链解析与分析。
 *
 * 两个入口：
 * 1. buildResolvedGraph(root, state) —— 发布期：从应用草稿出发，把每个
 *    `name@latest`（或省略 spec）按当时片段仓库解析为具体版本，整条链确定到
 *    `name@version`，产出可永久固定的 release.graph；同时收集引用环、
 *    缺失/已回收片段等问题（带具体链路）。
 * 2. analyzeReleaseGraph(release, state) —— 回退/读取前检：沿发布时已固定的
 *    图逐条核对钉定版本在仓库中是否仍存在（或已是回收墓碑）、内容哈希是否一致，
 *    并再次做环检测（覆盖导入/外部数据等适配器情形）。
 *
 * 链路身份用具体节点 `name@version`；同一条祖先路径上重复出现同一具体节点即引用环。
 * 钻石依赖（同一具体节点经不同分支到达）不是环。
 */
import { ValidationError } from './errors.js';
import { renderChain } from './format.js';
import { compareVersions } from './util.js';

export const MAX_CHAIN_DEPTH = 64;

/** 规范化一个引用声明：`'team.db'` 或 `{ name, spec, mount }` */
export function normalizeRef(ref) {
  if (typeof ref === 'string') ref = { name: ref };
  if (!ref || typeof ref !== 'object') {
    throw new ValidationError('引用必须是字符串或 { name, spec?, mount? } 对象');
  }
  if (typeof ref.name !== 'string' || !ref.name.trim()) {
    throw new ValidationError('引用缺少片段名 name');
  }
  const out = { name: ref.name.trim() };
  out.spec = ref.spec == null || ref.spec === '' ? 'latest' : String(ref.spec);
  if (ref.mount != null && ref.mount !== '') out.mount = String(ref.mount);
  return out;
}

export const specLabel = (ref) => `${ref.name}@${ref.spec}`;
export const concreteLabel = (name, version) => `${name}@${version}`;

/**
 * 在状态仓库中解析一个引用到具体片段版本。
 * @returns {{ok:true, name:string, version:string, record:object} | {ok:false, code:string, name:string, version:string, recycledAt?:number}}
 */
function resolveOne(ref, state) {
  const buckets = state.fragments || {};
  const tombstones = state.tombstones || [];
  const tombOf = (name, version) => tombstones.find((t) => t.name === name && t.version === version) ?? null;

  if (ref.spec === 'latest') {
    const bucket = buckets[ref.name];
    const versions = bucket ? Object.keys(bucket) : [];
    if (versions.length > 0) {
      const version = versions.reduce((best, v) => (compareVersions(v, best) > 0 ? v : best), versions[0]);
      return { ok: true, name: ref.name, version, record: bucket[version] };
    }
    const tomb = tombstones.filter((t) => t.name === ref.name).sort((a, b) => (b.recycledAt || 0) - (a.recycledAt || 0))[0];
    return {
      ok: false,
      code: tomb ? 'recycled-fragment' : 'missing-fragment',
      name: ref.name,
      version: 'latest',
      recycledAt: tomb?.recycledAt,
    };
  }

  const record = buckets[ref.name]?.[ref.spec];
  if (record) return { ok: true, name: ref.name, version: ref.spec, record };
  const tomb = tombOf(ref.name, ref.spec);
  return {
    ok: false,
    code: tomb ? 'recycled-fragment' : 'missing-fragment',
    name: ref.name,
    version: ref.spec,
    recycledAt: tomb?.recycledAt,
  };
}

/**
 * 发布期：把草稿引用链展开为钉定到具体版本的图。
 * @param {{label:string, refs:Array}} root 应用草稿根（label 如 `app:checkout`）
 * @param {object} state 持久化状态
 * @returns {{graph:object, problems:Array}}
 */
export function buildResolvedGraph(root, state) {
  const graph = {
    schema: 1,
    root: { id: 'root', kind: 'app', label: root.label, refCount: (root.refs || []).length },
    nodes: [],
    edges: [],
  };
  const problems = [];
  let seq = 0;

  const pushProblem = (p) => {
    const problem = { chainText: renderChain(p.chain), ...p };
    problems.push(problem);
  };

  /**
   * @param {object} ref 已规范化的引用
   * @param {string} fromId 父节点 occurrence id（'root' 或 n*）
   * @param {string[]} parentPath 从根到父节点的具体标签路径
   * @param {string[]} ancestry 当前 DFS 祖先上的具体节点标签（用于环检测）
   * @param {number} depth 当前引用深度（根的直接引用为 1）
   */
  function expand(ref, fromId, parentPath, ancestry, depth) {
    const requestedChain = [...parentPath, specLabel(ref)];

    if (depth > MAX_CHAIN_DEPTH) {
      pushProblem({ code: 'depth-exceeded', chain: requestedChain });
      return null;
    }

    const resolved = resolveOne(ref, state);
    if (!resolved.ok) {
      pushProblem({
        code: resolved.code,
        chain: requestedChain,
        name: resolved.name,
        version: resolved.version,
        recycledAt: resolved.recycledAt,
      });
      return null;
    }

    const { name, version, record } = resolved;
    const label = concreteLabel(name, version);
    const occId = `n${seq++}`;
    const edgeId = `e${graph.edges.length}`;
    graph.edges.push({ id: edgeId, from: fromId, to: occId, ref: { ...ref } });

    // 环：同一具体节点已在当前祖先路径上
    const cycleAt = ancestry.indexOf(label);
    if (cycleAt >= 0) {
      const cycleChain = [...parentPath, label];
      graph.nodes.push({
        id: occId,
        kind: 'fragment',
        name,
        version,
        label,
        contentHash: record.contentHash,
        refs: Array.isArray(record.refs) ? record.refs.map(normalizeRef) : [],
        cyclic: true,
      });
      pushProblem({
        code: 'cycle',
        chain: cycleChain,
        cycle: [...ancestry.slice(cycleAt), label],
        name,
        version,
      });
      return occId; // 不再展开环内节点
    }

    graph.nodes.push({
      id: occId,
      kind: 'fragment',
      name,
      version,
      label,
      contentHash: record.contentHash,
      refs: Array.isArray(record.refs) ? record.refs.map(normalizeRef) : [],
    });

    const myPath = [...parentPath, label];
    const nextAncestry = [...ancestry, label];
    for (const childRef of graph.nodes[graph.nodes.length - 1].refs) {
      expand(childRef, occId, myPath, nextAncestry, depth + 1);
    }
    return occId;
  }

  for (const ref of root.refs || []) {
    expand(normalizeRef(ref), 'root', [root.label], [], 1);
  }

  return { graph, problems };
}

/**
 * 回退/读取前检：沿发布记录中已固定的图遍历，核对仓库现状并检测环。
 * @returns {{ok:boolean, blockers:Array}}
 */
export function analyzeReleaseGraph(release, state) {
  const graph = release?.graph;
  const blockers = [];
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    return { ok: false, blockers: [{ code: 'missing-node', chain: ['<发布记录缺少 graph>'] }] };
  }

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const childrenByFrom = new Map();
  for (const edge of graph.edges) {
    if (!childrenByFrom.has(edge.from)) childrenByFrom.set(edge.from, []);
    childrenByFrom.get(edge.from).push(edge);
  }

  const visit = (nodeId, parentPath, ancestry) => {
    const isRoot = nodeId === 'root';
    const node = isRoot ? graph.root : nodeById.get(nodeId);
    if (!node) {
      blockers.push({ code: 'missing-node', chain: [...parentPath, String(nodeId)] });
      return;
    }
    const label = node.label || (node.kind === 'app' ? node.id : concreteLabel(node.name, node.version));
    const myPath = [...parentPath, label];

    if (node.kind === 'fragment') {
      const cycleAt = ancestry.indexOf(label);
      if (cycleAt >= 0) {
        blockers.push({
          code: 'cycle',
          chain: myPath,
          cycle: [...ancestry.slice(cycleAt), label],
          name: node.name,
          version: node.version,
        });
        return; // 环上不再继续展开
      }

      const record = state.fragments?.[node.name]?.[node.version] ?? null;
      const tomb = (state.tombstones || []).find((t) => t.name === node.name && t.version === node.version) ?? null;
      if (!record) {
        blockers.push({
          code: tomb ? 'recycled-fragment' : 'missing-fragment',
          chain: myPath,
          name: node.name,
          version: node.version,
          recycledAt: tomb?.recycledAt,
        });
      } else if (node.contentHash && record.contentHash && node.contentHash !== record.contentHash) {
        blockers.push({
          code: 'integrity-mismatch',
          chain: myPath,
          name: node.name,
          version: node.version,
          expectedHash: node.contentHash,
          actualHash: record.contentHash,
        });
      }

      const nextAncestry = [...ancestry, label];
      for (const edge of childrenByFrom.get(nodeId) || []) {
        visit(edge.to, myPath, nextAncestry);
      }
    } else {
      for (const edge of childrenByFrom.get(nodeId) || []) {
        visit(edge.to, myPath, ancestry);
      }
    }
  };

  visit('root', [], []);
  return {
    ok: blockers.length === 0,
    blockers: blockers.map((b) => ({ ...b, chainText: b.chainText || renderChain(b.chain) })),
  };
}
