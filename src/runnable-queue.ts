/**
 * 可运行队列 / 执行系统入口。
 *
 * 在优先级目录之上维护请求生命周期：
 *
 *   blocked --(依赖全部完成)--> ready --(dispatch)--> running --(complete)--> completed
 *      |                        |                       |
 *      +-------- cancel --------+------- cancel --------+--> cancelled
 *                                      |
 *                                      +--- fail(崩溃) ---> failed
 *
 * - 等待未完成依赖的请求（blocked）不进入可运行队列；
 * - 执行系统通过 register / markReady / dispatch / complete / cancel / fail
 *   这些入口登记请求的就绪、运行、完成（及取消、崩溃）状态；
 * - dispatch 按服务池领取有效优先级最高的就绪项，同分按登记序号；
 * - 领取后即转为 running，不会被重复派出；
 * - 完成 / 取消 / 失败都会通过目录的 detach 让下降沿真实依赖传播。
 */

import { PriorityDirectory } from "./priority-directory.ts";
import type { ChangeResult, RequestId } from "./priority-directory.ts";

export type RequestState =
  | "blocked"
  | "ready"
  | "running"
  | "completed"
  | "cancelled"
  | "failed";

export interface DispatchRecord {
  id: RequestId;
  pool: string;
  /** 领取时刻的有效优先级 */
  effective: number;
  seq: number;
}

export interface CompleteResult extends ChangeResult {
  /** 因本次完成而被解锁进入就绪队列的请求 */
  promoted: RequestId[];
}

const TERMINAL: ReadonlySet<RequestState> = new Set(["completed", "cancelled", "failed"]);

export class RunnableQueue {
  readonly directory = new PriorityDirectory();
  private states = new Map<RequestId, RequestState>();
  private readyByPool = new Map<string, Set<RequestId>>();

  state(id: RequestId): RequestState {
    const st = this.states.get(id);
    if (st === undefined) throw new Error(`unknown request: ${id}`);
    return st;
  }

  effectivePriority(id: RequestId): number {
    return this.directory.effectivePriority(id);
  }

  /** 某服务池当前的就绪项，按派出顺序（有效优先级降序、登记序号升序）排列。 */
  readyIds(pool: string): RequestId[] {
    const set = this.readyByPool.get(pool);
    if (!set) return [];
    return [...set].sort((a, b) => this.compareForDispatch(a, b));
  }

  /**
   * 登记请求。deps 中已完成的依赖视为已满足，不再形成等待边；
   * 仍有未完成依赖的请求进入 blocked，否则直接进入就绪队列。
   */
  register(id: RequestId, pool: string, base: number, deps: RequestId[] = []): ChangeResult {
    if (this.states.has(id)) throw new Error(`duplicate request id: ${id}`);
    for (const dep of deps) {
      if (dep !== id && !this.directory.has(dep)) {
        throw new Error(`unknown dependency: ${dep}`);
      }
    }
    const pending = deps.filter((dep) => dep === id || this.states.get(dep) !== "completed");
    const res = this.directory.register(id, pool, base, pending);
    if (!res.ok) return res; // 自依赖成环，未登记任何状态
    if (pending.length === 0) {
      this.states.set(id, "ready");
      this.enqueue(id, pool);
    } else {
      this.states.set(id, "blocked");
    }
    return res;
  }

  /**
   * 就绪登记入口：把依赖已全部完成的 blocked 请求登记为 ready。
   * 依赖完成时会自动调用；显式调用是幂等的。依赖未完成则拒绝。
   */
  markReady(id: RequestId): void {
    const st = this.state(id);
    if (st === "ready") return;
    if (st !== "blocked") throw new Error(`cannot mark a ${st} request ready`);
    if (!this.allDepsCompleted(id)) {
      throw new Error(`request ${id} still waits on unfinished dependencies`);
    }
    this.promote(id);
  }

  /**
   * 按服务池领取有效优先级最高的就绪项（同分按登记序号），并登记为 running。
   * 领取后从就绪队列移除，不会被重复派出。池内无就绪项时返回 null。
   */
  dispatch(pool: string): DispatchRecord | null {
    const set = this.readyByPool.get(pool);
    if (!set || set.size === 0) return null;
    let best: RequestId | null = null;
    for (const id of set) {
      if (best === null || this.compareForDispatch(id, best) < 0) best = id;
    }
    const id = best!;
    set.delete(id);
    this.states.set(id, "running");
    return {
      id,
      pool,
      effective: this.directory.effectivePriority(id),
      seq: this.directory.seqOf(id),
    };
  }

  /**
   * 完成登记入口：running -> completed。
   * 摘除其等待边（下降沿真实依赖传播），并解锁依赖全部完成的等待者。
   */
  complete(id: RequestId): CompleteResult {
    if (this.state(id) !== "running") {
      throw new Error(`only a running request can complete, ${id} is ${this.state(id)}`);
    }
    this.states.set(id, "completed");
    const waiters = this.directory.waitersOf(id);
    const affected = this.directory.detach(id);
    const promoted: RequestId[] = [];
    for (const waiter of waiters) {
      if (this.states.get(waiter) === "blocked" && this.allDepsCompleted(waiter)) {
        this.promote(waiter);
        promoted.push(waiter);
      }
    }
    return { ok: true, affected, promoted };
  }

  /**
   * 取消入口：任何非终态请求都可取消。
   * 就绪项被移出队列；其等待边被摘除，下降沿真实依赖传播，
   * 共享子请求只降到其余等待者要求的水平。
   * 注意：等待被取消请求的下游请求保持 blocked（其依赖永远不会完成）。
   */
  cancel(id: RequestId): ChangeResult {
    const st = this.state(id);
    if (TERMINAL.has(st)) throw new Error(`cannot cancel a ${st} request`);
    if (st === "ready") this.dequeue(id);
    this.states.set(id, "cancelled");
    return { ok: true, affected: this.directory.detach(id) };
  }

  /**
   * 崩溃登记入口：running -> failed（执行器崩溃后上报）。
   * 失败的请求不会被重复派出；等待它的请求保持 blocked。
   */
  fail(id: RequestId): ChangeResult {
    if (this.state(id) !== "running") {
      throw new Error(`only a running request can fail, ${id} is ${this.state(id)}`);
    }
    this.states.set(id, "failed");
    return { ok: true, affected: this.directory.detach(id) };
  }

  /** 更新基础优先级（升/降都沿真实依赖传播）。 */
  updateBasePriority(id: RequestId, base: number): ChangeResult {
    this.assertActive(id, "update base priority");
    return this.directory.setBasePriority(id, base);
  }

  /**
   * 新增等待依赖。成环则返回环并保持原图与状态不变。
   * 就绪请求新增未完成依赖后回到 blocked，不再留在可运行队列中。
   */
  addDependency(id: RequestId, dep: RequestId): ChangeResult {
    this.assertActive(id, "add a dependency");
    if (this.state(id) === "running") {
      throw new Error("cannot add a dependency to a running request");
    }
    if (dep !== id && !this.directory.has(dep)) {
      throw new Error(`unknown dependency: ${dep}`);
    }
    if (dep !== id && this.states.get(dep) === "completed") {
      return { ok: true, affected: [] }; // 依赖已满足，无需加边
    }
    const res = this.directory.addDependency(id, dep);
    if (res.ok && this.state(id) === "ready" && !this.allDepsCompleted(id)) {
      this.dequeue(id);
      this.states.set(id, "blocked");
    }
    return res;
  }

  /** 删除等待依赖；若因此不再有任何未完成依赖，则登记为就绪。 */
  removeDependency(id: RequestId, dep: RequestId): ChangeResult {
    this.assertActive(id, "remove a dependency");
    if (this.state(id) === "running") {
      throw new Error("cannot remove a dependency from a running request");
    }
    const res = this.directory.removeDependency(id, dep);
    if (this.state(id) === "blocked" && this.allDepsCompleted(id)) {
      this.promote(id);
    }
    return res;
  }

  private assertActive(id: RequestId, action: string): void {
    const st = this.state(id);
    if (TERMINAL.has(st)) throw new Error(`cannot ${action} on a ${st} request`);
  }

  private allDepsCompleted(id: RequestId): boolean {
    return this.directory
      .dependenciesOf(id)
      .every((d) => this.states.get(d) === "completed");
  }

  private promote(id: RequestId): void {
    this.states.set(id, "ready");
    this.enqueue(id, this.directory.poolOf(id));
  }

  private enqueue(id: RequestId, pool: string): void {
    let set = this.readyByPool.get(pool);
    if (!set) {
      set = new Set();
      this.readyByPool.set(pool, set);
    }
    set.add(id);
  }

  private dequeue(id: RequestId): void {
    this.readyByPool.get(this.directory.poolOf(id))?.delete(id);
  }

  /** 派发顺序：有效优先级降序，同分登记序号升序。 */
  private compareForDispatch(a: RequestId, b: RequestId): number {
    const ea = this.directory.effectivePriority(a);
    const eb = this.directory.effectivePriority(b);
    if (ea !== eb) return eb - ea;
    return this.directory.seqOf(a) - this.directory.seqOf(b);
  }
}
