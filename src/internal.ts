import type {
  Chunk,
  ConnectionId,
  RequestContext,
  RequestHandler,
  RequestId,
  TerminalKind,
} from "./types.ts";

/** 模块内部的连接状态（不对外暴露可变部分）。 */
export interface ConnectionState {
  connection: ConnectionId;
  /** 接纳时确定的连接组（不可变）；按组排空只影响同组连接。 */
  group: string;
  status: "active" | "closing" | "closed";
  closeKind: "none" | "graceful" | "force";
  /** 连接内最后已接纳序号（接纳过程中持续推进，排空开始时冻结）。 */
  lastAcceptedSeq: number;
  requests: Map<number, RequestState>;
  goAwaySent: boolean;
  goAwayInFlight: boolean;
  /** 首次 GOAWAY 冻结的接纳边界；重复通知继续绑定该值。 */
  goAwayLastAcceptedSeq: number | null;
  /** 首次 GOAWAY 所属排清代次；重复通知继续绑定原代次。 */
  goAwayDrainEpoch: number | null;
  closeInFlight: boolean;
  /** 最终期限已到期：该连接只允许强制关闭，不再走优雅关闭路径。 */
  expired: boolean;
  /**
   * 该连接当前生效的绝对截止时间：组排空期限与全局排空期限取更早者。
   * null 表示尚无任何排空期限覆盖本连接。
   */
  deadlineMs: number | null;
}

/** 模块内部的请求状态。 */
export interface RequestState {
  request: RequestId;
  status:
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "forceClosed";
  terminal: TerminalKind | null;
  /** handler 是否已退出（resolve 或 reject 均算退出）。 */
  executionExited: boolean;
  /** 是否已经开始执行（用于区分“仍在执行队列中”）。 */
  executionStarted: boolean;
  responseEnded: boolean;
  outstandingWrites: number;
  /** end() 的在途 Promise，保证 end 幂等（重复调用拿到同一个）。 */
  endPromise: Promise<void> | null;
  abort: AbortController;
  handler: RequestHandler;
  resolveDone: (kind: TerminalKind) => void;
  done: Promise<TerminalKind>;
  ctx: RequestContext | null;
}

/** 全局统计计数器。 */
export interface Stats {
  connectionsTotal: number;
  connectionsClosed: number;
  requestsAccepted: number;
  requestsTerminal: number;
  executionsStarted: number;
  executionsExited: number;
  staleCallbacks: number;
  /** 全部传输适配器操作（goaway/写/尾块/关闭）的在途数。 */
  transportOpsInFlight: number;
  terminals: Record<TerminalKind, number>;
}

export function createStats(): Stats {
  return {
    connectionsTotal: 0,
    connectionsClosed: 0,
    requestsAccepted: 0,
    requestsTerminal: 0,
    executionsStarted: 0,
    executionsExited: 0,
    staleCallbacks: 0,
    transportOpsInFlight: 0,
    terminals: {
      completed: 0,
      failed: 0,
      cancelled: 0,
      forceClosed: 0,
    },
  };
}

/** 等待某个谓词成立的一次性等待者列表。 */
export class WaiterList {
  private waiters: Array<() => boolean> = [];
  private resolvers: Array<() => void> = [];

  /** 注册一个等待者；谓词当前已成立则立即 resolve。 */
  add(predicate: () => boolean): Promise<void> {
    if (predicate()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.waiters.push(predicate);
      this.resolvers.push(resolve);
    });
  }

  /** 状态可能变化后重新评估所有等待者。 */
  reevaluate(): void {
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      if (this.waiters[i]()) {
        const resolve = this.resolvers[i];
        this.waiters.splice(i, 1);
        this.resolvers.splice(i, 1);
        resolve();
      }
    }
  }
}

/** 供测试与适配器使用的可手动落定的 Promise。 */
export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 供测试使用的块记录。 */
export interface RecordedChunk {
  request: RequestId;
  chunk: Chunk;
}
