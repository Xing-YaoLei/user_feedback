/**
 * 组装器：把一次已固定的发布图（release.graph）与仓库中钉定版本的片段内容
 * 组装成运行时配置包，并为**每一个叶子值**记录来源：
 *   - 来自哪个应用草稿 / 哪个片段的哪个具体版本；
 *   - 来自该源内容的哪一处路径（source.location）；
 *   - 经过怎样的引用链（chain，含每一跳的版本与挂载点）。
 *
 * 合并优先级（低 → 高）：同一节点的 refs 按声明顺序，后者覆盖前者；
 * 引用内容按 ref.mount 挂载到子树（未指定则合并到当前层根）；
 * 节点自身 content / 应用 values 优先级最高。
 */
import { collectLeaves, buildTree, parseSegments, deepClone } from './util.js';
import { analyzeReleaseGraph } from './chain.js';
import { ChainProblemError } from './errors.js';
import { describeProvenance } from './format.js';

export class ResolvedPackage {
  constructor({ appId, releaseId, createdAt, values, provenance }) {
    this.appId = appId;
    this.releaseId = releaseId;
    this.createdAt = createdAt;
    this.values = values;
    /** @type {Map<string, object>} 键为点分完整路径 */
    this.provenance = provenance instanceof Map ? provenance : new Map(provenance);
  }

  /** 按点分路径（或段数组）解释任意值的来源；不存在返回 undefined */
  explain(path) {
    const segs = parseSegments(path);
    return this.provenance.get(segs.join('.'));
  }

  /** 全部叶子的来源记录 */
  explainAll() {
    return [...this.provenance.values()];
  }

  /** 人类可读的来源说明 */
  describe(path) {
    const p = this.explain(path);
    return p ? describeProvenance(p) : `路径 ${path} 不在配置包中`;
  }

  toJSON() {
    return {
      appId: this.appId,
      releaseId: this.releaseId,
      createdAt: this.createdAt,
      values: this.values,
      provenance: this.explainAll(),
    };
  }
}

function cloneLink(link) {
  return {
    name: link.name,
    version: link.version,
    spec: link.spec ?? null,
    mount: link.mount ?? null,
  };
}

/**
 * 纯组装：给定已固定的图、应用草稿 values 与片段内容查找函数。
 * @param {object} graph release.graph
 * @param {object} draftValues 应用自身小配置
 * @param {string} appId
 * @param {string} releaseId
 * @param {(name:string, version:string)=>object|null} lookupFragment 返回片段版本记录
 * @param {number} createdAt
 */
export function assembleGraph(graph, draftValues, appId, releaseId, lookupFragment, createdAt) {
  const nodeById = new Map((graph.nodes || []).map((n) => [n.id, n]));
  const childrenByFrom = new Map();
  for (const edge of graph.edges || []) {
    if (!childrenByFrom.has(edge.from)) childrenByFrom.set(edge.from, []);
    childrenByFrom.get(edge.from).push(edge);
  }

  /**
   * 递归组装一个出现节点。
   * @param {string} occId 'root' 或图节点 id
   * @param {Array} chain 从根到本节点（含本节点对应片段）的引用链链接
   * @returns {{entries: Array<{segments:string[], value:unknown, prov:object}>}}
   */
  const assemble = (occId, chain) => {
    const isRoot = occId === 'root';
    const node = isRoot ? graph.root : nodeById.get(occId);
    if (!node) throw new ChainProblemError([{ code: 'missing-node', chain: [occId] }]);

    const ownContent = isRoot ? draftValues || {} : lookupFragment(node.name, node.version)?.content;
    if (ownContent == null) {
      throw new ChainProblemError([
        {
          code: 'missing-fragment',
          chain: isRoot ? [node.label] : [...chain.map((l) => `${l.name}@${l.version}`)],
          name: isRoot ? appId : node.name,
          version: isRoot ? releaseId : node.version,
        },
      ]);
    }

    /** @type {Array<{segments:string[], value:unknown, prov:object}>} */
    const entries = [];

    // 1) 子引用（优先级较低；按 edges 顺序，后声明的覆盖先声明的）
    for (const edge of childrenByFrom.get(occId) || []) {
      const childNode = nodeById.get(edge.to);
      if (!childNode) {
        throw new ChainProblemError([{ code: 'missing-node', chain: [node.label || occId, edge.to] }]);
      }
      const link = {
        name: childNode.name,
        version: childNode.version,
        spec: edge.ref?.spec ?? 'latest',
        mount: edge.ref?.mount ?? null,
      };
      const child = assemble(edge.to, [...chain, link]);
      const mountSegs = edge.ref?.mount ? parseSegments(edge.ref.mount) : [];
      for (const leaf of child.entries) {
        entries.push({
          segments: [...mountSegs, ...leaf.segments],
          value: leaf.value,
          prov: leaf.prov,
        });
      }
    }

    // 2) 本节点自身内容（最高优先级，覆盖同路径的子引用值）
    for (const leaf of collectLeaves(ownContent)) {
      const sourcePath = leaf.segments.join('.');
      const prov = isRoot
        ? {
            path: sourcePath,
            value: deepClone(leaf.value),
            source: { kind: 'app', name: appId, version: releaseId, location: `values.${sourcePath}` },
            chain: chain.map(cloneLink),
          }
        : {
            path: sourcePath,
            value: deepClone(leaf.value),
            source: { kind: 'fragment', name: node.name, version: node.version, location: sourcePath },
            chain: chain.map(cloneLink),
          };
      entries.push({ segments: leaf.segments.slice(), value: deepClone(leaf.value), prov });
    }

    // 3) 同路径后出现者胜（entries 顺序即优先级从低到高）
    const winners = new Map();
    for (const entry of entries) winners.set(entry.segments.join('.'), entry);
    return { entries: [...winners.values()] };
  };

  const rootResult = assemble('root', []);
  const rootEntries = rootResult.entries;
  const values = buildTree(rootEntries);
  const provenance = new Map();
  for (const entry of rootEntries) {
    const path = entry.segments.join('.');
    provenance.set(path, { ...entry.prov, path });
  }
  return new ResolvedPackage({ appId, releaseId, createdAt, values, provenance });
}

/**
 * 从一条已存储发布记录组装运行时包；先做链前检，存在环/回收/缺失/哈希问题时抛错。
 * @param {object} release 发布记录
 * @param {object} state 持久化状态
 * @param {{currentReleaseId?:string}} [options]
 */
export function assembleRelease(release, state, options = {}) {
  const analysis = analyzeReleaseGraph(release, state);
  if (!analysis.ok) {
    // 读取路径遇到损坏链时，统一用链路问题错误（回退路径会另行包装为 RollbackBlockedError）
    throw new ChainProblemError(analysis.blockers);
  }
  return assembleGraph(
    release.graph,
    release.draft?.values ?? {},
    release.appId,
    release.id,
    (name, version) => state.fragments?.[name]?.[version] ?? null,
    release.createdAt,
  );
}
