// 记录依赖图分析：
// 1) 可构造性最小不动点：必填记录边决定哪些记录不存在任何有限合法值；
//    可选/oneof/重复（含空重复）都不阻碍构造。
// 2) 自愿边（可选记录、oneof 记录选项、maxCount>=1 的重复记录）上的可达有向环
//    即“可终止且可反复增长”的增长环；maxCount=0 的重复边不产生边，故不会误判无界。

import type { RecordDef, Schema } from "./types.ts";

export type EdgeKind =
  | "required-message"
  | "optional-message"
  | "oneof-message"
  | "repeated-message";

export interface GraphEdge {
  from: string;
  field: string;
  number: number;
  kind: EdgeKind;
  to: string;
  multiplicity: bigint;
}

export interface RecordGraph {
  edges: Map<string, GraphEdge[]>;
  records: Map<string, RecordDef>;
}

export function buildGraph(schema: Schema): RecordGraph {
  const records = new Map<string, RecordDef>();
  const edges = new Map<string, GraphEdge[]>();
  for (const rec of schema.records) {
    records.set(rec.name, rec);
    edges.set(rec.name, []);
  }
  for (const rec of schema.records) {
    const list = edges.get(rec.name)!;
    for (const f of rec.fields) {
      if (f.kind === "message") {
        list.push({
          from: rec.name,
          field: f.name,
          number: f.number,
          kind: f.required ? "required-message" : "optional-message",
          to: f.record,
          multiplicity: 1n,
        });
      } else if (f.kind === "repeated" && f.element === "message") {
        // 最大重复数为 0 的递归边：该字段永远不写出，不构成图边。
        const count = typeof f.maxCount === "bigint" ? f.maxCount : BigInt(f.maxCount);
        if (count > 0n) {
          list.push({
            from: rec.name,
            field: f.name,
            number: f.number,
            kind: "repeated-message",
            to: f.record!,
            multiplicity: count,
          });
        }
      } else if (f.kind === "oneof") {
        for (const opt of f.options) {
          if (opt.type === "message") {
            list.push({
              from: rec.name,
              field: f.name,
              number: opt.number,
              kind: "oneof-message",
              to: opt.record!,
              multiplicity: 1n,
            });
          }
        }
      }
    }
  }
  return { edges, records };
}

/**
 * 可构造性最小不动点。
 * 初始集合 = 没有任何必填记录出边的记录；随后反复加入“所有必填出边都已可构造”的记录。
 * 收敛后仍不在集合中的记录不存在任何有限合法值。
 */
export function computeConstructible(graph: RecordGraph): Set<string> {
  const requiredEdges = new Map<string, GraphEdge[]>();
  for (const [name, list] of graph.edges) {
    requiredEdges.set(name, list.filter((e) => e.kind === "required-message"));
  }
  const constructible = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of graph.records.keys()) {
      if (constructible.has(name)) continue;
      const reqs = requiredEdges.get(name)!;
      if (reqs.every((e) => constructible.has(e.to))) {
        constructible.add(name);
        changed = true;
      }
    }
  }
  return constructible;
}

/** 在必填边构成的图上，从 root 出发寻找通向不可构造记录的字段链（用于见证报告） */
export function findUnproduceableWitness(
  graph: RecordGraph,
  root: string,
  constructible: Set<string>,
): { witness: string[]; blockedField: GraphEdge } {
  const stack: string[] = [];
  const onStack = new Set<string>();

  function dfs(name: string): { witness: string[]; blockedField: GraphEdge } | null {
    stack.push(name);
    onStack.add(name);
    for (const edge of graph.edges.get(name)!) {
      if (edge.kind !== "required-message") continue;
      if (onStack.has(edge.to)) {
        // 必填边成环：返回到环目标为止的链（目标只出现一次），闭合边即当前边
        return { witness: [...stack], blockedField: edge };
      }
      if (!constructible.has(edge.to)) {
        const deeper = dfs(edge.to);
        if (deeper) return deeper;
      }
    }
    onStack.delete(name);
    stack.pop();
    return null;
  }

  const result = dfs(root);
  // root 本身不可构造却没找到边（理论上不会发生），兜底返回
  if (!result) {
    throw new Error("内部错误：无法生成不可构造见证");
  }
  return result;
}

export interface FoundCycle {
  /** 环上节点，cycle[i] 经 cycleEdges[i] 到 cycle[(i+1)%n] */
  cycle: string[];
  cycleEdges: GraphEdge[];
  /** 从 root 到环入口的节点序列（不含环上节点） */
  prefix: string[];
  /** 与 prefix 对应的边，prefixEdges[i] 从 prefix[i] 出发 */
  prefixEdges: GraphEdge[];
}

/**
 * 在自愿边（可选/oneof/重复）构成的图上，DFS 找一条从 root 可达的有向环。
 * 环上必含至少一条自愿边（图本身只由自愿边 + 必填边构成，而可构造记录之间
 * 不可能存在纯必填边环），因此可在任意环边处终止。
 */
export function findGrowthCycle(
  graph: RecordGraph,
  root: string,
  constructible: Set<string>,
): FoundCycle | null {
  const voluntary = (e: GraphEdge): boolean => e.kind !== "required-message";

  const state = new Map<string, 0 | 1 | 2>(); // 0=未访问 1=在栈上 2=完成
  for (const name of graph.records.keys()) state.set(name, 0);
  const nodeStack: string[] = [];
  const edgeStack: GraphEdge[] = [];

  function dfs(name: string): FoundCycle | null {
    state.set(name, 1);
    nodeStack.push(name);
    for (const edge of graph.edges.get(name)!) {
      if (!voluntary(edge)) continue;
      if (!constructible.has(edge.to)) continue;
      const s = state.get(edge.to)!;
      if (s === 1) {
        const idx = nodeStack.indexOf(edge.to);
        const cycleNodes = nodeStack.slice(idx);
        const cycleEdges = edgeStack.slice(idx).concat(edge);
        const prefix = nodeStack.slice(0, idx);
        const prefixEdges = edgeStack.slice(0, idx);
        return { cycle: cycleNodes, cycleEdges, prefix, prefixEdges };
      }
      if (s === 0) {
        edgeStack.push(edge);
        const found = dfs(edge.to);
        if (found) return found;
        edgeStack.pop();
      }
    }
    nodeStack.pop();
    state.set(name, 2);
    return null;
  }

  return dfs(root);
}
