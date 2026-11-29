import { ABORT_ERROR_NAME } from './types.ts';
import type {
  CleanupFn,
  DiagnosticKind,
  ErrorEntry,
  ErrorKind,
  FallbackOptions,
  Interceptor,
  InterceptorContext,
  RequestOutcome,
  SpawnOptions,
} from './types.ts';
import type { DiagnosticCollector } from './diagnostics.ts';
import { ResponseStream } from './response-stream.ts';
import type { InterceptorRuntime } from './runtime.ts';

/** 构造一个与 Web 约定一致的 AbortError；若已有同类 reason 则原样返回。 */
export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === ABORT_ERROR_NAME) return reason;
  const err = new Error('请求已被取消');
  err.name = ABORT_ERROR_NAME;
  return err;
}

function describeError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) return { name: error.name, message: error.message };
  return { name: typeof error, message: String(error) };
}

interface ErrorRecord {
  kind: ErrorKind;
  /** 同类错误内的稳定排序键：业务错误为发生序号，清理错误为清理注册序号。 */
  order: number;
  error: unknown;
}

interface CleanupEntry {
  fn: CleanupFn;
  /** 注册序号，注册越早数字越小。 */
  seq: number;
}

/**
 * 构造作用域的上下文「视图」。
 *
 - 子视图以父视图为原型：读穿透到父级，写只落在自己视图（修改视图隔离）；
 - 运行时能力（requestId/signal/response/deferCleanup/spawn 等）作为自身属性挂载，
 *   其中方法类属性不可枚举，避免污染插件的业务字段遍历。
 */
function buildContextView(scope: RequestScope, parentView: InterceptorContext | null): InterceptorContext {
  const view = Object.create(parentView ?? null) as InterceptorContext;
  Object.defineProperties(view, {
    requestId: { value: scope.requestId, enumerable: true },
    scopeId: { value: scope.id, enumerable: true },
    depth: { value: scope.depth, enumerable: true },
    signal: { value: scope.signal, enumerable: true },
    response: { get: () => scope.response, enumerable: true },
    closed: {
      enumerable: true,
      get: () => scope.closedFlag,
    },
    deferCleanup: { value: (fn: CleanupFn) => scope.registerCleanup(fn), enumerable: false },
    spawn: { value: (options?: SpawnOptions) => scope.spawnChild(options), enumerable: false },
    reportDiagnostic: {
      value: (kind: DiagnosticKind, message: string, detail?: unknown) =>
        scope.reportDiagnostic(kind, message, detail),
      enumerable: false,
    },
  });
  return view;
}

/**
 * 一个请求作用域：持有自己的上下文视图、取消控制器、响应流、清理队列与在途执行计数。
 */
export class RequestScope {
  readonly seq: number;
  readonly id: string;
  /** 原请求 ID：根请求与其所有后代作用域共享。 */
  readonly requestId: string;
  readonly depth: number;
  readonly controller = new AbortController();
  readonly signal: AbortSignal;
  /**
   * 响应输出流。
   *
   * 正常情况下全程是同一条流；仅当主链尝试以流错误终结、但从未送出任何块（未提交）时，
   * 降级会为备用链换成一条干净的新流，避免「主链已占用终点」的错误语义泄漏给备用链。
   */
  private responseImpl: ResponseStream;
  readonly ctx: InterceptorContext;
  readonly chain: Interceptor[];

  /** 备用链配置；null 表示本作用域不启用降级。 */
  private readonly fallback: FallbackOptions | null;

  private readonly cleanups: CleanupEntry[] = [];
  private cleanupSeqCounter = 0;
  private readonly children: RequestScope[] = [];
  private childCounter = 0;
  /** 当前尝试产生的错误记录；切换备用链时整体归档（见 supersededErrors）。 */
  private errorRecords: ErrorRecord[] = [];
  private businessOrderCounter = 0;
  /** 首次尝试被备用链吸收的错误；null 表示未发生降级。 */
  private superseded: ErrorEntry[] | null = null;
  private attemptCount = 0;
  private fallbackUsedFlag = false;
  /** 主链已报出可切换错误：封住父作用域的新子请求，避免主链游离回调在备用链期间另起子请求。 */
  private sealed = false;
  /** 当前链路尝试代号；用于隔离主链迟到回调对备用链尝试错误记录的污染。 */
  private attemptTag = 1;
  /**
   * 运行时错误去重命名空间。
   *
   * 主链尝试（含其子作用域）共用 `primary`；备用链尝试改用独立命名空间，
   * 这样复用同一个错误对象实例重新抛出时，仍会被如实记为一次新的失败。
   */
  private errorNamespace = 'primary';

  /** 在途执行数：已启动但尚未 settle 的 Promise（主要是未被 await 的 next 后续链路）。 */
  private pendingCount = 0;
  private readonly idleWaiters: Array<() => void> = [];
  private readonly closedWaiters: Array<() => void> = [];

  closedFlag = false;
  private cleanupRanCount = 0;
  private outcome: RequestOutcome | null = null;
  private readonly parentAbortListener: (() => void) | null;

  private readonly runtime: InterceptorRuntime;
  private readonly parent: RequestScope | null;

  constructor(
    runtime: InterceptorRuntime,
    parent: RequestScope | null,
    id: string,
    seq: number,
    chain: Interceptor[],
    fallback: FallbackOptions | null = null,
  ) {
    this.runtime = runtime;
    this.parent = parent;
    this.seq = seq;
    this.id = id;
    this.requestId = parent ? parent.requestId : id;
    this.depth = parent ? parent.depth + 1 : 0;
    this.chain = chain;
    this.fallback = fallback ? { chain: [...fallback.chain], canSwitch: fallback.canSwitch } : null;
    this.signal = this.controller.signal;
    this.responseImpl = new ResponseStream(this.requestId, this.id, runtime.diagnostics);
    this.ctx = buildContextView(this, parent ? parent.ctx : null);

    // 取消向下传播：父级 abort 时用同一 reason 中止本作用域。
    if (parent) {
      this.parentAbortListener = () => {
        if (!this.signal.aborted) this.controller.abort(parent.signal.reason);
      };
      if (parent.signal.aborted) {
        this.controller.abort(parent.signal.reason);
        this.parentAbortListener = null;
      } else {
        parent.signal.addEventListener('abort', this.parentAbortListener, { once: true });
      }
    } else {
      this.parentAbortListener = null;
    }
  }

  private get response(): ResponseStream {
    return this.responseImpl;
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  get result(): RequestOutcome | null {
    return this.outcome;
  }

  /**
   * 跟踪一段在途执行。
   *
   * 即使插件提前返回、没有 await 这段 Promise，运行模块仍然通过 pendingCount 跟踪它，
   * 清理边界会等待它真正退出；同时挂兜底 catch，避免游离 Promise 触发 unhandledRejection。
   */
  track<T>(promise: Promise<T>): Promise<T> {
    this.pendingCount++;
    const tracked = promise.then(
      (value) => {
        this.settlePending();
        return value;
      },
      (error) => {
        this.settlePending();
        throw error;
      },
    );
    tracked.catch(() => {});
    return tracked;
  }

  /** 等待所有已启动的在途执行全部退出（可重入，期间允许新增在途执行）。 */
  async whenIdle(): Promise<void> {
    while (this.pendingCount > 0) {
      await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
    }
  }

  /** 等待作用域关闭（清理完成）。 */
  whenClosed(): Promise<void> {
    if (this.closedFlag) return Promise.resolve();
    return new Promise<void>((resolve) => this.closedWaiters.push(resolve));
  }

  /** 登记异步清理动作；作用域关闭后的迟到登记走诊断入口并被拒绝。 */
  registerCleanup(fn: CleanupFn): () => void {
    if (this.closedFlag) {
      this.reportDiagnostic('late-cleanup', '作用域已关闭，迟到登记的清理动作被拒绝');
      return () => {};
    }
    const entry: CleanupEntry = { fn, seq: this.cleanupSeqCounter++ };
    this.cleanups.push(entry);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const index = this.cleanups.indexOf(entry);
      if (index >= 0) this.cleanups.splice(index, 1);
    };
  }

  /** 发起经过同一套拦截器的子请求。 */
  spawnChild(options: SpawnOptions = {}): Promise<RequestOutcome> {
    // 取消优先：已取消的作用域停止接收新的子请求，统一以 AbortError 拒绝。
    if (this.signal.aborted) {
      return Promise.reject(createAbortError(this.signal.reason));
    }
    // 未取消但已关闭（正常结束后的迟到调用）：走诊断入口。
    if (this.closedFlag) {
      const err = new Error(`作用域 ${this.id} 已关闭，不能再发起子请求`);
      err.name = 'LateCallError';
      this.reportDiagnostic('late-failure', '关闭后迟到的子请求被拒绝', err);
      return Promise.reject(err);
    }
    // 主链已报出可切换错误：封住新子请求，保证备用链结果不混入主链游离回调发起的子请求。
    if (this.sealed) {
      const err = new Error(`作用域 ${this.id} 已进入降级，不能再发起子请求`);
      err.name = 'FallbackSealedError';
      this.reportDiagnostic('late-failure', '降级后迟到的子请求被拒绝', err);
      return Promise.reject(err);
    }

    const childId = options.id ?? `${this.id}>child${this.childCounter++}`;
    const child = this.runtime.createScope(this, childId, options.chain ?? this.chain, options.fallback ?? null);
    this.children.push(child);

    // 注意：不能用 this.track(childRun) —— 子作用域生命周期由其自身 run() 跟踪，
    // 父作用域 close 时通过 child.whenClosed() 等待；若再计入父级 pendingCount，
    // 父 whenIdle 会等待一个需要父关闭才能完成的 Promise，形成自等待死锁。
    const childRun = this.runtime.runScope(child, options.init);
    // 同步挂兜底处理器（同一 Promise），杜绝调用方延迟 await 时的 unhandledRejection。
    childRun.then(
      () => {},
      () => {},
    );
    // 非 async 包装：返回的 Promise 与 childRun 同构，reject 时已自带处理器。
    return childRun.then(
      (outcome) => outcome,
      (error: unknown) => {
        if (error instanceof Error && child.result) {
          (error as Error & { outcome?: RequestOutcome }).outcome = child.result;
        }
        throw error;
      },
    );
  }

  /** 供上下文视图调用的诊断入口，自动附带原请求 ID 与作用域 ID。 */
  reportDiagnostic(kind: DiagnosticKind, message: string, detail?: unknown): void {
    this.runtime.diagnostics.report(kind, this.requestId, this.id, message, detail);
  }

  /** 记录业务错误；同一异常沿多层 next 传播只记录一次（运行时级别按引用去重）。 */
  recordBusinessError(error: unknown): void {
    if (!this.runtime.markErrorSeen(error, this.errorNamespace)) return;
    this.errorRecords.push({ kind: 'business', order: this.businessOrderCounter++, error });
  }

  /**
   * 记录某次尝试产生的业务错误。
   *
   * 主链报出可切换错误后，其作用域内可能仍有游离回调在备用链尝试期间迟到失败；
   * 这些错误属于已归档的主链尝试，不应进入备用链的结果。通过尝试代号拦截。
   */
  private recordAttemptBusinessError(error: unknown, attemptTag: number): void {
    if (attemptTag !== this.attemptTag) {
      // 归档尝试的迟到错误：只做运行时去重登记，不写入当前尝试结果。
      this.runtime.markErrorSeen(error);
      return;
    }
    this.recordBusinessError(error);
  }

  private recordCleanupError(error: unknown, regSeq: number): void {
    if (!this.runtime.markErrorSeen(error, this.errorNamespace)) return;
    this.errorRecords.push({ kind: 'cleanup', order: regSeq, error });
  }

  /** 作用域主入口：执行插件链 →（必要时）降级到备用链 → 分层清理 → 产出结果。 */
  async run(init?: (ctx: InterceptorContext) => void | Promise<void>): Promise<RequestOutcome> {
    this.attemptCount = 1;
    try {
      if (init) await init(this.ctx);
      // 顶层链不重复 track：链内每个被调用的 next 已各自计入在途跟踪。
      await this.dispatchLayer(this.chain, 0);
    } catch (error) {
      // 正常情况下 dispatchLayer 内已记录；这里覆盖 init 失败等兜底路径。
      this.recordBusinessError(error);
    }

    // —— 在主链尝试结算之前就决定是否降级 ——
    // 此时主链可能仍有在途子请求，按需求先取消它们，再由结算流程等待退出。
    const switchable = this.shouldSwitchToFallback();
    if (switchable) {
      // 先封住新子请求，再取消仍在运行的子请求：主链迟到的游离回调不能再另起子请求。
      this.sealed = true;
      this.cancelRunningChildren(createAbortError());
    }

    // 主链尝试结算：等待在途任务退出 → 先子后父清理 → 处理仍在输出的响应流。
    // 已决定降级时不在此终结响应流，把它留给备用链输出。
    await this.whenIdle();
    await this.settleAttempt(switchable);

    // 等待清理期间可能又有迟到的写入把响应提交掉；提交后不再降级。
    const runFallback = switchable && !this.signal.aborted && !this.isCommitted();
    if (runFallback) {
      // 主链若已用流错误终结过一条从未送出块的流，为备用链换一条干净的新流。
      if (this.responseImpl.isTerminal) {
        this.responseImpl = new ResponseStream(this.requestId, this.id, this.runtime.diagnostics);
      }
      const fallbackChain = this.fallback!.chain;
      this.archiveAttemptErrors();
      this.fallbackUsedFlag = true;
      this.attemptCount = 2;
      this.attemptTag = 2;
      this.errorNamespace = `fallback:${this.id}`;
      try {
        await this.dispatchLayer(fallbackChain, 0);
      } catch (error) {
        this.recordBusinessError(error);
      }
      await this.whenIdle();
      await this.settleAttempt();
    }

    await this.close();
    return this.outcome as RequestOutcome;
  }

  /**
   * 判断是否应切换到备用链：
   * - 配置了备用链，且本次仍处于主链尝试；
   * - 主链报出业务错误（没有业务错误就谈不上「报错后降级」）；
   * - 响应尚未提交（首块未送出，且没有显式正常结束的空响应）；
   * - 请求未被取消；
   * - 业务错误通过 canSwitch 判定（缺省视为可切换）。
   */
  private shouldSwitchToFallback(): boolean {
    if (this.fallback === null || this.attemptCount !== 1) return false;
    if (this.signal.aborted) return false;
    if (this.isCommitted()) return false;
    const firstBusiness = this.errorRecords.find((r) => r.kind === 'business');
    if (!firstBusiness) return false;
    const predicate = this.fallback.canSwitch;
    return predicate ? predicate(firstBusiness.error) : true;
  }

  /** 响应是否已提交：首块已送出，或已显式正常结束的空响应。流以 error/destroy 终结不算提交。 */
  private isCommitted(): boolean {
    return this.response.started || this.response.terminalState === 'end';
  }

  /** 决定切换时取消本作用域下仍在运行的子请求（取消会继续向下传播）。 */
  private cancelRunningChildren(reason: unknown): void {
    for (const child of this.children) {
      if (child.closedFlag) continue;
      if (!child.signal.aborted) child.controller.abort(reason);
    }
  }

  /** 归档主链尝试的错误（作为被备用链吸收的错误对外暴露），并清空当前错误记录。 */
  private archiveAttemptErrors(): void {
    this.superseded = this.collectEntries(this.errorRecords);
    this.errorRecords = [];
    this.businessOrderCounter = 0;
  }

  /**
   * 洋葱模型分层调度。
   * 每个 next 只允许调用一次；关闭后的迟到 next 调用走诊断入口并返回 rejected Promise。
   */
  private dispatchLayer(chain: Interceptor[], index: number): Promise<void> {
    if (index >= chain.length) return Promise.resolve();
    const plugin = chain[index];
    const attemptTag = this.attemptTag;
    let called = false;

    const next = (): Promise<void> => {
      if (called) {
        const err = new Error(
          `作用域 ${this.id} 第 ${index} 层的 next 被重复调用，每个 next 只允许调用一次`,
        );
        err.name = 'DoubleNextError';
        if (this.closedFlag) {
          this.reportDiagnostic('late-next', err.message);
        }
        return Promise.reject(err);
      }
      called = true;
      // 即使插件没有 await 这个 next（提前返回），后续链路也作为在途执行被跟踪，
      // 清理边界会等待它真正退出；track 内部挂了兜底 catch，游离拒绝不会变成 unhandledRejection。
      return this.track(this.dispatchLayer(chain, index + 1));
    };

    return (async () => {
      try {
        await plugin(this.ctx, next, this.signal);
      } catch (error) {
        // 业务错误在抛出的第一层记录；rethrow 后沿多层 next 传播时因去重只保留一次。
        this.recordAttemptBusinessError(error, attemptTag);
        throw error;
      }
    })();
  }

  /**
   * 一次链路尝试的结算边界，严格按需求顺序：
   * 1. 等待本身的全部在途执行退出；
   * 2. 先清理子作用域（子作用域内部递归遵循同一顺序）；
   * 3. 处理仍在输出的响应流：取消时销毁，业务失败时以流错误结束；
   * 4. 本作用域清理动作按逆注册顺序逐个 await，单个失败不阻断其余；
   * 5. 清空清理队列，保证备用链结算时不会重复执行主链的清理动作。
   *
   * `willFallback` 为 true 时（本次结算后还要跑备用链），不终结响应流：
   * 此时错误按「未提交」处理，响应流留给备用链输出。
   */
  private async settleAttempt(willFallback = false): Promise<void> {
    await this.whenIdle();

    // 子作用域的关闭由其自身 run 驱动；这里显式等待，保证先子后父。
    for (const child of [...this.children]) {
      await child.whenClosed();
    }

    if (!willFallback && this.response.started && !this.response.isTerminal) {
      if (this.signal.aborted) {
        // 取消时仍在输出的流：按取消信号销毁，并保留清理诊断。
        this.reportDiagnostic(
          'stream-destroyed-on-cleanup',
          '清理边界到达时响应流仍在输出，按取消信号销毁',
        );
        this.response.destroy(this.signal.reason);
      } else {
        // 响应已经开始输出后发生业务失败：以流错误结束流，并保留清理诊断。
        // 从未送出块的失败不改写响应流，错误由请求结果结算（与基线一致）。
        const firstBusiness = this.errorRecords.find((r) => r.kind === 'business');
        if (firstBusiness) this.response.fail(firstBusiness.error);
      }
      await this.response.waitForEnd();
    }

    // 逆注册顺序等待清理完成。
    for (let i = this.cleanups.length - 1; i >= 0; i--) {
      const entry = this.cleanups[i];
      try {
        await entry.fn();
      } catch (error) {
        this.recordCleanupError(error, entry.seq);
      }
      this.cleanupRanCount++;
    }
    this.cleanups.length = 0;
  }

  /** 最终关闭：结算各次尝试后收尾并对外产出结果。 */
  private async close(): Promise<void> {
    if (this.closedFlag) return;

    // 兜底：正常情况下流已在 settleAttempt 中处理；这里覆盖未经过尝试结算的路径。
    await this.whenIdle();
    if (this.response.started && !this.response.isTerminal) {
      if (this.signal.aborted) {
        this.response.destroy(this.signal.reason);
      } else {
        const firstBusiness = this.errorRecords.find((r) => r.kind === 'business');
        if (firstBusiness) this.response.fail(firstBusiness.error);
      }
      await this.response.waitForEnd();
    }

    if (this.parentAbortListener && this.parent) {
      this.parent.signal.removeEventListener('abort', this.parentAbortListener);
    }

    this.closedFlag = true;
    this.outcome = this.buildOutcome();
    const waiters = this.closedWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private collectEntries(records: ErrorRecord[]): ErrorEntry[] {
    // 稳定排序规则（每个作用域独立排序，ErrorEntry 上携带 scopeSeq 供跨作用域汇总）：
    // 1) 业务错误优先于清理错误；
    // 2) 同类错误按作用域内稳定序号升序：业务错误为发生序号、清理错误为清理注册序号；
    //    跨作用域汇总时再以 ErrorEntry.scopeSeq（作用域创建序号）为首要稳定键。
    const sorted = [...records].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'business' ? -1 : 1;
      return a.order - b.order;
    });

    return sorted.map((record) => {
      const { name, message } = describeError(record.error);
      return {
        kind: record.kind,
        scopeSeq: this.seq,
        order: record.order,
        error: record.error,
        name,
        message,
      };
    });
  }

  private buildOutcome(): RequestOutcome {
    const errors = this.collectEntries(this.errorRecords);

    const hasBusinessError = errors.some((e) => e.kind === 'business');
    const status = this.resolveStatus(hasBusinessError);

    return {
      requestId: this.requestId,
      scopeId: this.id,
      status,
      mainError: errors[0] ?? null,
      additionalErrors: errors.slice(1),
      errors,
      diagnostics: [...this.runtime.diagnostics.byScope(this.id)],
      scopeSeq: this.seq,
      responseStarted: this.response.started,
      responseEnded: this.response.terminalState,
      responseTerminationCount: this.response.terminationCount,
      cleanupCount: this.cleanupRanCount,
      fallbackUsed: this.fallbackUsedFlag,
      supersededErrors: this.superseded,
      attemptCount: this.attemptCount,
    };
  }

  private resolveStatus(hasBusinessError: boolean): RequestOutcome['status'] {
    if (hasBusinessError) return this.signal.aborted ? 'aborted' : 'failed';
    if (this.errorRecords.some((r) => r.kind === 'cleanup')) return 'failed';
    return this.signal.aborted ? 'cancelled' : 'completed';
  }

  private settlePending(): void {
    this.pendingCount--;
    if (this.pendingCount === 0) {
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }
}
