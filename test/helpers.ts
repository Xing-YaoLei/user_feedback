import { deferred, type Deferred } from "../src/internal.ts";
import type {
  Chunk,
  ConnectionId,
  GoAwayNotice,
  RequestContext,
  RequestId,
  Scheduler,
  TransportAdapter,
} from "../src/types.ts";

/**
 * 手动调度器：截止时间任务排队不自动执行，由测试显式 advance 触发；
 * 微任务仍走原生 queueMicrotask，tick() 负责把微任务队列排空。
 */
export class ManualScheduler implements Scheduler {
  private seq = 0;
  readonly jobs = new Map<number, { fn: () => void; dueAt: number }>();
  private currentTime = 0;

  setNow(ms: number): void {
    this.currentTime = ms;
  }

  now(): number {
    return this.currentTime;
  }

  setTimeout(fn: () => void, ms: number): number {
    const id = ++this.seq;
    this.jobs.set(id, { fn, dueAt: this.currentTime + Math.max(0, ms) });
    return id;
  }

  clearTimeout(handle: number | object): void {
    this.jobs.delete(handle as number);
  }

  queueMicrotask(fn: () => void): void {
    queueMicrotask(fn);
  }

  /** 触发所有到期任务（推进虚拟时钟并按 dueAt 判断）。 */
  advanceTo(ms: number): void {
    this.currentTime = ms;
    for (const [id, job] of [...this.jobs]) {
      if (job.dueAt <= ms) {
        this.jobs.delete(id);
        job.fn();
      }
    }
  }

  /** 立刻触发全部挂起任务（测试到期语义）。 */
  fireAll(): void {
    const jobs = [...this.jobs.values()];
    this.jobs.clear();
    for (const job of jobs) job.fn();
  }

  pendingCount(): number {
    return this.jobs.size;
  }
}

/** 排空微任务队列（可嵌套 await，多轮直到稳定）。 */
export async function tick(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

export interface TransportHooks {
  sendGoAway?: (notice: GoAwayNotice) => Promise<void> | void;
  writeChunk?: (request: RequestId, chunk: Chunk) => Promise<void> | void;
  endResponse?: (request: RequestId) => Promise<void> | void;
  close?: (connection: ConnectionId) => Promise<void> | void;
  forceClose?: (connection: ConnectionId) => Promise<void> | void;
}

/** 可控传输适配器：记录所有调用，可用 hook 注入阻塞/延迟/失败。 */
export class ControlledTransport implements TransportAdapter {
  readonly goAways: GoAwayNotice[] = [];
  readonly writes: Array<{ request: RequestId; chunk: Chunk }> = [];
  readonly ends: RequestId[] = [];
  readonly closes: ConnectionId[] = [];
  readonly forceCloses: ConnectionId[] = [];
  private readonly hooks: TransportHooks;

  constructor(hooks: TransportHooks = {}) {
    this.hooks = hooks;
  }

  async sendGoAway(notice: GoAwayNotice): Promise<void> {
    this.goAways.push(notice);
    await this.hooks.sendGoAway?.(notice);
  }

  async writeChunk(request: RequestId, chunk: Chunk): Promise<void> {
    this.writes.push({ request, chunk });
    await this.hooks.writeChunk?.(request, chunk);
  }

  async endResponse(request: RequestId): Promise<void> {
    this.ends.push(request);
    await this.hooks.endResponse?.(request);
  }

  async close(connection: ConnectionId): Promise<void> {
    this.closes.push(connection);
    await this.hooks.close?.(connection);
  }

  async forceClose(connection: ConnectionId): Promise<void> {
    this.forceCloses.push(connection);
    await this.hooks.forceClose?.(connection);
  }
}

/** 一个可由外部控制落定时机的 handler。 */
export interface BlockingHandler {
  (ctx: RequestContext): Promise<void>;
  /** 等待 handler 被调用（携带上下文）。 */
  started: Promise<RequestContext>;
  /** 允许 handler 返回。 */
  release(): void;
  /** 让 handler 抛错。 */
  fail(err?: Error): void;
  /** handler 观察到 abort 信号。 */
  aborted: Promise<void>;
}

/**
 * 构造阻塞型 handler：进入后停在 started，直到 release/fail；
 * 若 signal 先 abort，则 aborted resolve 并以错误拒绝。
 */
export function blockingHandler(): BlockingHandler {
  const startedDef: Deferred<RequestContext> = deferred();
  const releaseDef: Deferred<void> = deferred();
  const abortedDef: Deferred<void> = deferred();
  let failErr: Error | null = null;

  const fn = (async (ctx: RequestContext): Promise<void> => {
    startedDef.resolve(ctx);
    if (ctx.signal.aborted) {
      abortedDef.resolve();
      throw new Error("aborted");
    }
    const onAbort = (): void => abortedDef.resolve();
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    await Promise.race([
      releaseDef.promise,
      new Promise<never>((_, reject) => {
        ctx.signal.addEventListener(
          "abort",
          () => reject(failErr ?? new Error("aborted")),
          { once: true },
        );
      }),
    ]);
  }) as BlockingHandler;

  fn.started = startedDef.promise;
  fn.release = (): void => releaseDef.resolve();
  fn.fail = (err?: Error): void => {
    failErr = err ?? new Error("handler failure");
    releaseDef.reject(failErr);
  };
  fn.aborted = abortedDef.promise;
  return fn;
}

/** 可手动落定的传输操作 gate，用于制造在途写/关闭。 */
export function gate(): { promise: Promise<void>; resolve: () => void } {
  const d = deferred<void>();
  return { promise: d.promise, resolve: () => d.resolve() };
}
