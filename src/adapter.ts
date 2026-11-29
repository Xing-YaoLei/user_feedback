import { StreamCancelledError } from './errors.ts';

/** 响应头：快照身份 + 下一游标（null 表示没有下一页）。 */
export interface PageHeader {
  snapshotId: string;
  nextCursor: string | null;
}

export type ReadResult = { done: true } | { done: false; bytes: Uint8Array };

/**
 * 一页的读取流：先拿到响应头（此时本页尚未读完，客户端即可用
 * nextCursor 预取后页），再逐条返回字节记录，最后返回正常结束标记。
 */
export interface PageStream {
  header(): Promise<PageHeader>;
  read(): Promise<ReadResult>;
  cancel(): Promise<void>;
}

/** 调用方适配器：按游标打开一页。同一快照内同一游标必须重播相同记录。 */
export interface PageAdapter {
  open(cursor: string | null): PageStream | Promise<PageStream>;
}

// ---------------------------------------------------------------------------
// 本地合成适配器：内存数据 + 故障注入，用于测试与演示，不依赖真实外部服务。
// ---------------------------------------------------------------------------

export interface SyntheticPage {
  records: Uint8Array[];
  nextCursor: string | null;
}

export interface SyntheticHooks {
  /** 打开流之前触发；抛错即打开失败（可抛 SnapshotExpiredError 模拟过期）。 */
  onOpen?: (cursor: string | null, attempt: number) => void;
  /** 改写响应头（模拟快照身份 / 下一游标被改变）。 */
  headerOverride?: (cursor: string | null, attempt: number) => Partial<PageHeader> | undefined;
  /** 在投递第 index 条记录之前触发；抛错即断流（可异步等待测试闸门）。 */
  beforeRecord?: (cursor: string | null, attempt: number, index: number) => void | Promise<void>;
  /** 每条记录的人工延迟，用于制造交错时序。 */
  readDelayMs?: (cursor: string | null, attempt: number, index: number) => number;
  /** 改写某次尝试的页数据（模拟重读时前缀被改变）。 */
  pageOverride?: (cursor: string | null, attempt: number) => SyntheticPage | undefined;
}

export interface SyntheticAdapterOptions {
  snapshotId?: string;
  start: SyntheticPage;
  pages?: Record<string, SyntheticPage>;
  hooks?: SyntheticHooks;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export class SyntheticAdapter implements PageAdapter {
  snapshotId: string;
  start: SyntheticPage;
  pages: Record<string, SyntheticPage>;
  hooks: SyntheticHooks;
  /** 观测点：每次 open 的游标与第几次尝试。 */
  opens: Array<{ cursor: string | null; attempt: number }> = [];
  /** 观测点：每次实际投递的记录。 */
  reads: Array<{ cursor: string | null; attempt: number; index: number }> = [];
  activeStreams = 0;
  maxActiveStreams = 0;
  cancelledStreams = 0;
  attemptCounts: Map<string, number> = new Map();

  constructor(options: SyntheticAdapterOptions) {
    this.snapshotId = options.snapshotId ?? 'snap-1';
    this.start = options.start;
    this.pages = options.pages ?? {};
    this.hooks = options.hooks ?? {};
  }

  open(cursor: string | null): PageStream {
    const key = cursor === null ? '<start>' : cursor;
    const attempt = (this.attemptCounts.get(key) ?? 0) + 1;
    this.attemptCounts.set(key, attempt);
    this.opens.push({ cursor, attempt });
    if (this.hooks.onOpen) this.hooks.onOpen(cursor, attempt);
    const base = cursor === null ? this.start : this.pages[cursor];
    if (!base) throw new Error(`synthetic adapter: unknown cursor ${key}`);
    const override = this.hooks.pageOverride ? this.hooks.pageOverride(cursor, attempt) : undefined;
    const page = override ?? base;
    this.activeStreams += 1;
    if (this.activeStreams > this.maxActiveStreams) this.maxActiveStreams = this.activeStreams;
    return new SyntheticStream(this, cursor, attempt, page);
  }

  streamClosed(stream: SyntheticStream): void {
    if (!stream.closed) {
      stream.closed = true;
      this.activeStreams -= 1;
    }
  }
}

export class SyntheticStream implements PageStream {
  adapter: SyntheticAdapter;
  cursor: string | null;
  attempt: number;
  page: SyntheticPage;
  index = 0;
  cancelled = false;
  closed = false;

  constructor(adapter: SyntheticAdapter, cursor: string | null, attempt: number, page: SyntheticPage) {
    this.adapter = adapter;
    this.cursor = cursor;
    this.attempt = attempt;
    this.page = page;
  }

  async header(): Promise<PageHeader> {
    if (this.cancelled) throw new StreamCancelledError();
    const override = this.adapter.hooks.headerOverride
      ? this.adapter.hooks.headerOverride(this.cursor, this.attempt)
      : undefined;
    return {
      snapshotId: override && override.snapshotId !== undefined ? override.snapshotId : this.adapter.snapshotId,
      nextCursor: override && override.nextCursor !== undefined ? override.nextCursor : this.page.nextCursor,
    };
  }

  async read(): Promise<ReadResult> {
    if (this.cancelled) throw new StreamCancelledError();
    const hook = this.adapter.hooks.beforeRecord;
    if (hook) await hook(this.cursor, this.attempt, this.index);
    if (this.cancelled) throw new StreamCancelledError();
    const delayHook = this.adapter.hooks.readDelayMs;
    const delay = delayHook ? delayHook(this.cursor, this.attempt, this.index) : 0;
    if (delay > 0) await sleep(delay);
    if (this.cancelled) throw new StreamCancelledError();
    if (this.index >= this.page.records.length) {
      this.adapter.streamClosed(this);
      return { done: true };
    }
    const bytes = this.page.records[this.index];
    this.adapter.reads.push({ cursor: this.cursor, attempt: this.attempt, index: this.index });
    this.index += 1;
    return { done: false, bytes };
  }

  async cancel(): Promise<void> {
    if (!this.cancelled) {
      this.cancelled = true;
      this.adapter.cancelledStreams += 1;
    }
    this.adapter.streamClosed(this);
  }
}
