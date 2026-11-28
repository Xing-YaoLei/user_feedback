/**
 * 请求优先级目录。
 *
 * 维护请求之间的“等待”依赖图（必须保持无环），并沿图的反向（等待者 -> 被等待者）
 * 继承优先级：
 *
 *   有效优先级 = max(自身基础优先级, 所有活跃等待者的有效优先级)
 *
 * 所有变更（登记、加边、删边、改基础值、摘除等待者）都只沿真实依赖边做局部
 * 传播，升优先级与降优先级走同一条传播路径；一次变更不会重算完全无关的分支。
 * 每个变更结果都暴露受影响节点（旧值 -> 新值）以及每个受影响节点当前有效
 * 优先级的一条有效继承路径。
 */

export type RequestId = string;

export interface PriorityChange {
  id: RequestId;
  /** 变更前的有效优先级 */
  previous: number;
  /** 变更后的有效优先级 */
  current: number;
  /**
   * 当前有效优先级的一条有效继承路径：从提供该最大值的基础优先级源头
   * 一路到本节点（沿 等待者 -> 被等待者 方向）。
   */
  inheritedVia: RequestId[];
}

export interface ChangeResult {
  /** false 表示变更被拒绝（目前仅因为成环） */
  ok: boolean;
  /** 有效优先级发生变化的节点，按传播顺序排列 */
  affected: PriorityChange[];
  /** 当 ok === false 时，给出构成的环（首尾相同） */
  cycle?: RequestId[];
}

interface Node {
  id: RequestId;
  pool: string;
  base: number;
  /** 登记序号，单调递增，用于同分时按登记顺序派发 */
  seq: number;
  effective: number;
  /** 本请求等待的依赖（id -> dep 表示 id 等待 dep 完成） */
  deps: Set<RequestId>;
  /** 正在等待本请求的活跃请求 */
  waiters: Set<RequestId>;
}

export class PriorityDirectory {
  private nodes = new Map<RequestId, Node>();
  private nextSeq = 0;

  has(id: RequestId): boolean {
    return this.nodes.has(id);
  }

  private must(id: RequestId): Node {
    const node = this.nodes.get(id);
    if (!node) throw new Error(`unknown request: ${id}`);
    return node;
  }

  seqOf(id: RequestId): number {
    return this.must(id).seq;
  }

  poolOf(id: RequestId): string {
    return this.must(id).pool;
  }

  baseOf(id: RequestId): number {
    return this.must(id).base;
  }

  effectivePriority(id: RequestId): number {
    return this.must(id).effective;
  }

  /** 本请求等待的依赖 */
  dependenciesOf(id: RequestId): RequestId[] {
    return [...this.must(id).deps];
  }

  /** 等待本请求的活跃请求 */
  waitersOf(id: RequestId): RequestId[] {
    return [...this.must(id).waiters];
  }

  /**
   * 登记请求。deps 为等待依赖；自依赖会被拒绝并返回环。
   * 新请求作为等待者可能抬高其依赖的有效优先级，沿依赖边传播。
   */
  register(id: RequestId, pool: string, base: number, deps: RequestId[] = []): ChangeResult {
    if (this.nodes.has(id)) throw new Error(`duplicate request id: ${id}`);
    if (!Number.isInteger(base)) {
      throw new Error(`base priority must be an integer, got ${base}`);
    }
    for (const dep of deps) {
      if (dep === id) return { ok: false, affected: [], cycle: [id, id] };
      if (!this.nodes.has(dep)) throw new Error(`unknown dependency: ${dep}`);
    }
    const node: Node = {
      id,
      pool,
      base,
      seq: this.nextSeq++,
      effective: base,
      deps: new Set(),
      waiters: new Set(),
    };
    this.nodes.set(id, node);
    for (const dep of deps) {
      node.deps.add(dep);
      this.must(dep).waiters.add(id);
    }
    // 新节点没有等待者，自身有效优先级即基础值；只需向依赖方向传播
    return { ok: true, affected: this.recomputeFrom(deps) };
  }

  /**
   * 新增等待边 id -> dep（id 等待 dep）。
   * 若成环则返回环并保持原图不变；否则沿依赖方向传播可能的上升。
   */
  addDependency(id: RequestId, dep: RequestId): ChangeResult {
    const node = this.must(id);
    this.must(dep);
    if (dep === id) return { ok: false, affected: [], cycle: [id, id] };
    if (node.deps.has(dep)) return { ok: true, affected: [] };
    // 若 dep 沿“等待”边可达 id，则 id -> dep 会闭合出环
    const path = this.pathBetween(dep, id);
    if (path) return { ok: false, affected: [], cycle: [id, ...path] };
    node.deps.add(dep);
    this.must(dep).waiters.add(id);
    return { ok: true, affected: this.recomputeFrom([dep]) };
  }

  /** 删除等待边 id -> dep，dep 可能因失去等待者而下降，沿依赖传播。 */
  removeDependency(id: RequestId, dep: RequestId): ChangeResult {
    const node = this.must(id);
    this.must(dep);
    if (!node.deps.delete(dep)) return { ok: true, affected: [] };
    this.must(dep).waiters.delete(id);
    return { ok: true, affected: this.recomputeFrom([dep]) };
  }

  /** 更新基础优先级，升或降都沿真实依赖传播。 */
  setBasePriority(id: RequestId, base: number): ChangeResult {
    if (!Number.isInteger(base)) {
      throw new Error(`base priority must be an integer, got ${base}`);
    }
    const node = this.must(id);
    if (node.base === base) return { ok: true, affected: [] };
    node.base = base;
    return { ok: true, affected: this.recomputeFrom([id]) };
  }

  /**
   * 摘除 id 作为等待者的所有出边（完成/取消/失败时调用）。
   * 其每个依赖可能因失去这个等待者而下降，下降沿真实依赖继续传播；
   * 若依赖仍被其他等待者等待，则只降到其余等待者要求的水平。
   */
  detach(id: RequestId): PriorityChange[] {
    const node = this.must(id);
    const deps = [...node.deps];
    for (const dep of deps) {
      this.must(dep).waiters.delete(id);
    }
    node.deps.clear();
    return this.recomputeFrom(deps);
  }

  /**
   * 当前有效优先级的一条有效继承路径：
   * 从提供最大值的基础优先级源头到本节点（等待者 -> 被等待者）。
   */
  inheritancePath(id: RequestId): RequestId[] {
    let node = this.must(id);
    const path: RequestId[] = [id];
    const seen = new Set<RequestId>([id]);
    while (node.effective > node.base) {
      // 有效优先级超过基础值，必然来自某个等待者；取最大者（同分取登记早的）
      let best: Node | null = null;
      for (const w of node.waiters) {
        const wn = this.must(w);
        if (
          best === null ||
          wn.effective > best.effective ||
          (wn.effective === best.effective && wn.seq < best.seq)
        ) {
          best = wn;
        }
      }
      if (best === null || best.effective !== node.effective || seen.has(best.id)) break;
      seen.add(best.id);
      path.unshift(best.id);
      node = best;
    }
    return path;
  }

  private computeEffective(node: Node): number {
    let eff = node.base;
    for (const w of node.waiters) {
      const we = this.must(w).effective;
      if (we > eff) eff = we;
    }
    return eff;
  }

  /**
   * 从给定节点出发做局部重算：只有有效优先级真正变化的节点才把变化
   * 继续推向它的依赖；与变更无关的分支根本不会被访问。
   * 单次变更的单调性（只升或只降）保证工作列表收敛。
   */
  private recomputeFrom(starts: RequestId[]): PriorityChange[] {
    const changes: PriorityChange[] = [];
    const queue: RequestId[] = [];
    const queued = new Set<RequestId>();
    for (const s of starts) {
      if (!queued.has(s)) {
        queued.add(s);
        queue.push(s);
      }
    }
    while (queue.length > 0) {
      const id = queue.shift()!;
      queued.delete(id);
      const node = this.must(id);
      const next = this.computeEffective(node);
      if (next !== node.effective) {
        changes.push({ id, previous: node.effective, current: next, inheritedVia: [] });
        node.effective = next;
        for (const dep of node.deps) {
          if (!queued.has(dep)) {
            queued.add(dep);
            queue.push(dep);
          }
        }
      }
    }
    for (const change of changes) {
      change.inheritedVia = this.inheritancePath(change.id);
    }
    return changes;
  }

  /** 沿“等待”边从 from 搜索 to，返回路径（含首尾）；不可达返回 null。 */
  private pathBetween(from: RequestId, to: RequestId): RequestId[] | null {
    const parent = new Map<RequestId, RequestId>();
    const seen = new Set<RequestId>([from]);
    const stack: RequestId[] = [from];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === to) {
        const path: RequestId[] = [cur];
        let p = cur;
        while (parent.has(p)) {
          p = parent.get(p)!;
          path.unshift(p);
        }
        return path;
      }
      for (const dep of this.must(cur).deps) {
        if (!seen.has(dep)) {
          seen.add(dep);
          parent.set(dep, cur);
          stack.push(dep);
        }
      }
    }
    return null;
  }
}
