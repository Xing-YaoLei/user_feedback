import { DiagnosticCollector } from './diagnostics.ts';
import { RequestScope, createAbortError } from './scope.ts';
import type {
  FallbackOptions,
  Interceptor,
  InterceptorContext,
  RequestOutcome,
  SpawnOptions,
} from './types.ts';

export interface DispatchOptions extends SpawnOptions {
  /** 根请求 ID；默认按 root0、root1 自动生成。 */
  id?: string;
  /** 根请求自带的取消信号；外部 abort 会传播给整条作用域树。 */
  signal?: AbortSignal;
  /**
   * 备用链配置：主链在写出响应前报出可切换的业务错误时，
   * 取消主链在途子请求、等待清理退出后，从原请求输入再跑一次备用链。
   */
  fallback?: FallbackOptions;
}

/**
 * 拦截器运行时。
 *
 * - 多个根请求并发执行，上下文、取消、清理、错误集合彼此隔离；
 * - 全局维护「已记录错误」集合，保证同一异常沿多层 next 传播只记录一次；
 * - diagnostics() 是带原请求 ID 的迟到调用诊断入口。
 */
export class InterceptorRuntime {
  readonly diagnostics = new DiagnosticCollector();
  private readonly chain: Interceptor[];
  private rootCounter = 0;
  private scopeSeqCounter = 0;
  private readonly roots: RequestScope[] = [];
  /**
   * 已记录过的对象错误：按引用去重，但按「尝试命名空间」隔离。
   *
   * - 主链尝试共用 `primary` 命名空间：同一异常沿多层 next、跨父子作用域传播只记录一次；
   * - 备用链尝试使用独立命名空间：即便抛出的是同一个错误对象实例，也必须作为一次新的失败记录。
   */
  private readonly seenObjectErrors = new WeakMap<object, Set<string>>();
  /** 已记录过的原始值错误，同样按命名空间隔离。 */
  private readonly seenPrimitiveErrors = new Map<string, Set<string>>();

  constructor(chain: Interceptor[]) {
    this.chain = [...chain];
  }

  /** 由作用域工厂调用：创建子作用域，分配全局稳定的创建序号。 */
  createScope(
    parent: RequestScope | null,
    id: string,
    chain?: Interceptor[],
    fallback?: FallbackOptions | null,
  ): RequestScope {
    const scope = new RequestScope(
      this,
      parent,
      id,
      this.scopeSeqCounter++,
      chain ?? this.chain,
      fallback ?? null,
    );
    return scope;
  }

  /**
   * 标记错误已记录；返回 false 表示同一异常在该命名空间内此前已记录过，应跳过。
   *
   * `namespace` 默认是 `primary`（主链尝试）。备用链尝试必须传自己的命名空间，
   * 以免复用同一个错误对象实例时被主链的去重状态吞掉。
   */
  markErrorSeen(error: unknown, namespace = 'primary'): boolean {
    if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
      let seen = this.seenObjectErrors.get(error as object);
      if (!seen) {
        seen = new Set();
        this.seenObjectErrors.set(error as object, seen);
      }
      if (seen.has(namespace)) return false;
      seen.add(namespace);
      return true;
    }
    const key = `${typeof error}:${String(error)}`;
    let seen = this.seenPrimitiveErrors.get(key);
    if (!seen) {
      seen = new Set();
      this.seenPrimitiveErrors.set(key, seen);
    }
    if (seen.has(namespace)) return false;
    seen.add(namespace);
    return true;
  }

  /** 执行一个根请求；失败时 reject，并在 error.outcome 上附带完整结果。 */
  async dispatch(options: DispatchOptions = {}): Promise<RequestOutcome> {
    const id = options.id ?? `root${this.rootCounter++}`;
    const root = this.createScope(null, id, options.chain ?? this.chain, options.fallback ?? null);
    this.roots.push(root);

    if (options.signal) {
      if (options.signal.aborted) {
        root.controller.abort(options.signal.reason ?? createAbortError());
      } else {
        options.signal.addEventListener(
          'abort',
          () => root.controller.abort(options.signal!.reason ?? createAbortError()),
          { once: true },
        );
      }
    }

    const outcome = await this.runScope(root, options.init);
    return outcome;
  }

  /** 运行某个作用域并统一产出/抛出语义。 */
  async runScope(
    scope: RequestScope,
    init?: (ctx: InterceptorContext) => void | Promise<void>,
  ): Promise<RequestOutcome> {
    const outcome = await scope.run(init);
    if (outcome.mainError) {
      const error = outcome.mainError.error;
      if (error instanceof Error) {
        (error as Error & { outcome?: RequestOutcome }).outcome = outcome;
        throw error;
      }
      const wrapped = new Error(outcome.mainError.message);
      (wrapped as Error & { outcome?: RequestOutcome }).outcome = outcome;
      throw wrapped;
    }
    return outcome;
  }

  /** 取消指定根请求（连同其全部子作用域）。 */
  cancelRoot(requestId: string, reason?: unknown): boolean {
    const root = this.roots.find((r) => r.requestId === requestId);
    if (!root) return false;
    if (!root.signal.aborted) root.controller.abort(reason ?? createAbortError());
    return true;
  }

  /** 取消全部根请求。 */
  cancelAll(reason?: unknown): void {
    for (const root of this.roots) {
      if (!root.signal.aborted) root.controller.abort(reason ?? createAbortError());
    }
  }

  /** 等待全部根请求关闭（清理完成）。 */
  async settleAll(): Promise<RequestOutcome[]> {
    return Promise.all(this.roots.map((r) => r.whenClosed().then(() => r.result as RequestOutcome)));
  }

  /** 诊断入口：全部迟到调用事件。 */
  getDiagnostics(): readonly import('./types.ts').DiagnosticEvent[] {
    return this.diagnostics.all();
  }

  /** 诊断入口：按原请求 ID 查询。 */
  getDiagnosticsFor(requestId: string): readonly import('./types.ts').DiagnosticEvent[] {
    return this.diagnostics.byRequest(requestId);
  }
}
