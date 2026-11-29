import { createHash, type Hash } from 'node:crypto';
import {
  ProtocolError,
  RetryExhaustedError,
  SnapshotExpiredError,
  SnapshotInconsistencyError,
} from './errors.ts';
import type { PageAdapter, PageStream } from './adapter.ts';

export interface IteratorOptions {
  /** 单记录最大字节数，超过即 ProtocolError。 */
  maxRecordBytes: number;
  /** 允许向前预取的页数（不含当前正在递交的前页）。 */
  prefetchPages: number;
  /** 实际在途调用数上限。 */
  maxInFlight: number;
  /** 总缓存预算（字节）。后页不能占尽前页继续读取所需的空间。 */
  cacheBudgetBytes: number;
  /** 每页失败后的重试预算（从页首重读的次数）。 */
  retryBudget: number;
  /** 起始游标，默认 null（从头开始）。 */
  startCursor?: string | null;
  /** 游标环容量：保留多少个已完成页的定位信息。 */
  ringSize?: number;
}

/** 输出记录：按页和页内位置标记。 */
export interface IteratorRecord {
  snapshotId: string;
  pageIndex: number;
  offsetInPage: number;
  bytes: Uint8Array;
}

export type PageStatus = 'pending' | 'opening' | 'reading' | 'ended' | 'failed';
export type CleanupState = 'active' | 'closing' | 'closed';

export interface PageSummary {
  index: number;
  cursor: string | null;
  nextCursor: string | null;
  status: PageStatus;
  bufferedRecords: number;
  bufferedBytes: number;
  delivered: number;
  retries: number;
}

/** 游标环中已完成页的定位信息。 */
export interface CompletedPageEntry {
  index: number;
  cursor: string | null;
  nextCursor: string | null;
  recordCount: number;
  digestHex: string;
}

export interface IteratorState {
  snapshotId: string | null;
  cleanup: CleanupState;
  failed: string | null;
  currentPage: number;
  deliveredInCurrentPage: number;
  deliveredTotal: number;
  bytesBuffered: number;
  inFlight: number;
  pages: PageSummary[];
  completedRing: CompletedPageEntry[];
  ringDropped: number;
}

export interface PositionInfo {
  snapshotId: string | null;
  pageIndex: number;
  deliveredInPage: number;
  deliveredTotal: number;
  cursor: string | null;
  nextCursor: string | null;
}

interface PageState {
  index: number;
  cursor: string | null;
  nextCursor: string | null;
  headerKnown: boolean;
  status: PageStatus;
  buffer: Uint8Array[];
  bufferedBytes: number;
  deliveredCount: number;
  /** 已递交记录的带长度定界摘要（随递交持续累积，跨重试保持）。 */
  deliveredDigest: Hash;
  retries: number;
  stream: PageStream | undefined;
  streamCounted: boolean;
  ended: boolean;
  error: unknown;
}

/** 带长度定界的摘要：每条记录先写 8 字节长度再写内容，避免拼接歧义。 */
function updateRecordDigest(hash: Hash, bytes: Uint8Array): void {
  const len = Buffer.allocUnsafe(8);
  len.writeBigUInt64LE(BigInt(bytes.byteLength), 0);
  hash.update(len);
  hash.update(bytes);
}

/**
 * 分页 RPC 迭代器（单消费者）。
 *
 * 保证：
 * - 严格按页序递交，后页可预读但绝不越过前页；
 * - 已交给应用的记录不会再次出现；失败页在重试预算内从页首重读，
 *   跳过已递交前缀前核对其条数与带长度定界的摘要，前缀或下一游标
 *   改变即报快照不一致并终止，不继续拼接；
 * - 快照过期明确终止，不自动换新快照；
 * - 应用只观察到原快照的一段有序前缀。
 */
export class PaginatedIterator implements AsyncIterableIterator<IteratorRecord> {
  adapter: PageAdapter;
  maxRecordBytes: number;
  prefetchPages: number;
  maxInFlight: number;
  cacheBudgetBytes: number;
  retryBudget: number;
  ringSize: number;

  pages: PageState[] = [];
  nextPageIndex = 0;
  tailCursor: string | null;
  tailExhausted = false;
  completedRing: CompletedPageEntry[] = [];
  ringDropped = 0;
  snapshotId: string | null = null;
  cleanup: CleanupState = 'active';
  failedError: Error | null = null;
  finished = false;
  inFlight = 0;
  totalBuffered = 0;
  /** 在途 read 的预占字节（按 maxRecordBytes 计），使预算严格。 */
  reservedBytes = 0;
  deliveredTotal = 0;
  waiters: Array<() => void> = [];
  closePromise: Promise<void> | null = null;

  constructor(adapter: PageAdapter, options: IteratorOptions) {
    this.adapter = adapter;
    this.maxRecordBytes = options.maxRecordBytes;
    this.prefetchPages = options.prefetchPages;
    this.maxInFlight = options.maxInFlight;
    this.cacheBudgetBytes = options.cacheBudgetBytes;
    this.retryBudget = options.retryBudget;
    this.ringSize = options.ringSize ?? 16;
    this.tailCursor = options.startCursor ?? null;
    if (!Number.isInteger(this.maxRecordBytes) || this.maxRecordBytes <= 0)
      throw new ProtocolError('maxRecordBytes must be a positive integer');
    if (!Number.isInteger(this.prefetchPages) || this.prefetchPages < 0)
      throw new ProtocolError('prefetchPages must be a non-negative integer');
    if (!Number.isInteger(this.maxInFlight) || this.maxInFlight <= 0)
      throw new ProtocolError('maxInFlight must be a positive integer');
    if (!Number.isInteger(this.cacheBudgetBytes) || this.cacheBudgetBytes < this.maxRecordBytes)
      throw new ProtocolError('cacheBudgetBytes must be an integer >= maxRecordBytes');
    if (!Number.isInteger(this.retryBudget) || this.retryBudget < 0)
      throw new ProtocolError('retryBudget must be a non-negative integer');
    if (!Number.isInteger(this.ringSize) || this.ringSize <= 0)
      throw new ProtocolError('ringSize must be a positive integer');
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<IteratorRecord> {
    return this;
  }

  async next(): Promise<IteratorResult<IteratorRecord>> {
    while (true) {
      if (this.failedError) throw this.failedError;
      if (this.cleanup !== 'active') return { done: true, value: undefined };
      if (this.finished) return { done: true, value: undefined };
      const front = this.pages[0];
      if (front === undefined) {
        this.kick();
        await this.waitForChange();
        continue;
      }
      if (front.buffer.length > 0) {
        const bytes = front.buffer.shift() as Uint8Array;
        front.bufferedBytes -= bytes.byteLength;
        this.totalBuffered -= bytes.byteLength;
        updateRecordDigest(front.deliveredDigest, bytes);
        const record: IteratorRecord = {
          snapshotId: this.snapshotId as string,
          pageIndex: front.index,
          offsetInPage: front.deliveredCount,
          bytes,
        };
        front.deliveredCount += 1;
        this.deliveredTotal += 1;
        this.kick();
        return { done: false, value: record };
      }
      if (front.status === 'failed') {
        await this.recoverFront(front);
        continue;
      }
      if (front.ended) {
        // 页正常结束（空页同样走到这里）：推进游标。
        this.completePage(front);
        if (front.nextCursor === null) {
          this.finished = true;
          return { done: true, value: undefined };
        }
        continue;
      }
      this.kick();
      await this.waitForChange();
    }
  }

  async return(): Promise<IteratorResult<IteratorRecord>> {
    await this.close();
    return { done: true, value: undefined };
  }

  /** 当前定位信息（来自游标环 + 前页）。 */
  position(): PositionInfo {
    const front = this.pages[0];
    return {
      snapshotId: this.snapshotId,
      pageIndex: front ? front.index : this.nextPageIndex,
      deliveredInPage: front ? front.deliveredCount : 0,
      deliveredTotal: this.deliveredTotal,
      cursor: front ? front.cursor : (this.tailExhausted ? null : this.tailCursor),
      nextCursor: front ? front.nextCursor : null,
    };
  }

  /** 可查询状态：当前页、已递交位置、缓存/在途占用与清理状态。 */
  state(): IteratorState {
    const front = this.pages[0];
    return {
      snapshotId: this.snapshotId,
      cleanup: this.cleanup,
      failed: this.failedError ? this.failedError.message : null,
      currentPage: front ? front.index : this.nextPageIndex,
      deliveredInCurrentPage: front ? front.deliveredCount : 0,
      deliveredTotal: this.deliveredTotal,
      bytesBuffered: this.totalBuffered,
      inFlight: this.inFlight,
      pages: this.pages.map(p => ({
        index: p.index,
        cursor: p.cursor,
        nextCursor: p.nextCursor,
        status: p.status,
        bufferedRecords: p.buffer.length,
        bufferedBytes: p.bufferedBytes,
        delivered: p.deliveredCount,
        retries: p.retries,
      })),
      completedRing: this.completedRing.map(e => ({ ...e })),
      ringDropped: this.ringDropped,
    };
  }

  /** 取消：关闭全部未完成流；实际退出前保留相应占用。 */
  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.cleanup = 'closing';
    this.kick();
    this.closePromise = (async () => {
      const streams: PageStream[] = [];
      for (const p of this.pages) if (p.stream) streams.push(p.stream);
      await Promise.all(streams.map(s => s.cancel().catch(() => undefined)));
      // 流全部确认关闭后才释放占用
      for (const p of this.pages) {
        p.stream = undefined;
        p.streamCounted = false;
        p.buffer = [];
        p.bufferedBytes = 0;
      }
      this.inFlight = 0;
      this.totalBuffered = 0;
      this.cleanup = 'closed';
      this.kick();
    })();
    return this.closePromise;
  }

  // ------------------------------------------------------------------ 内部

  newPage(cursor: string | null): PageState {
    const page: PageState = {
      index: this.nextPageIndex,
      cursor,
      nextCursor: null,
      headerKnown: false,
      status: 'pending',
      buffer: [],
      bufferedBytes: 0,
      deliveredCount: 0,
      deliveredDigest: createHash('sha256'),
      retries: 0,
      stream: undefined,
      streamCounted: false,
      ended: false,
      error: undefined,
    };
    this.nextPageIndex += 1;
    return page;
  }

  kick(): void {
    if (this.cleanup === 'active' && this.failedError === null) {
      this.ensurePages();
      this.ensureStreams();
    }
    const waiters = this.waiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  /** 依据已知的下一游标链，把页描述补齐到 前页 + prefetchPages。 */
  ensurePages(): void {
    while (this.pages.length < 1 + this.prefetchPages) {
      const last = this.pages[this.pages.length - 1];
      if (last === undefined) {
        if (this.tailExhausted) return;
        this.pages.push(this.newPage(this.tailCursor));
        continue;
      }
      if (!last.headerKnown || last.nextCursor === null) return;
      this.pages.push(this.newPage(last.nextCursor));
    }
  }

  /** 在 maxInFlight 上限内为 pending 页打开流。 */
  ensureStreams(): void {
    for (const p of this.pages) {
      if (this.inFlight >= this.maxInFlight) return;
      if (p.status !== 'pending') continue;
      p.status = 'opening';
      p.streamCounted = true;
      this.inFlight += 1;
      void this.runPage(p);
    }
  }

  async runPage(p: PageState): Promise<void> {
    let stream: PageStream | undefined;
    try {
      stream = await this.adapter.open(p.cursor);
      if (this.cleanup !== 'active' || this.failedError) {
        try { await stream.cancel(); } catch { /* 忽略 */ }
        this.releaseStream(p);
        return;
      }
      const header = await stream.header();
      if (this.snapshotId === null) this.snapshotId = header.snapshotId;
      else if (header.snapshotId !== this.snapshotId)
        throw new SnapshotInconsistencyError(
          `snapshot identity changed from ${this.snapshotId} to ${header.snapshotId} at page ${p.index}`);
      p.nextCursor = header.nextCursor;
      p.headerKnown = true;
    } catch (err) {
      this.handleReadFailure(p, stream, err);
      return;
    }
    p.stream = stream;
    p.status = 'reading';
    this.kick();
    void this.readToEnd(p, stream).catch(err => this.handleReadFailure(p, stream, err));
  }

  /** 读循环：受缓存预算门控；前页之外的页须为前页保留空间。 */
  async readToEnd(p: PageState, stream: PageStream): Promise<void> {
    while (true) {
      if (this.cleanup !== 'active' || this.failedError) return;
      while (!this.canBufferFor(p)) {
        if (this.cleanup !== 'active' || this.failedError) return;
        await this.waitForChange();
      }
      this.reservedBytes += this.maxRecordBytes;
      let rec;
      try {
        rec = await stream.read();
      } finally {
        this.reservedBytes -= this.maxRecordBytes;
      }
      if (this.cleanup !== 'active' || this.failedError) return;
      if (rec.done) {
        p.ended = true;
        p.status = 'ended';
        this.releaseStream(p);
        this.kick();
        return;
      }
      if (rec.bytes.byteLength > this.maxRecordBytes)
        throw new ProtocolError(
          `record of ${rec.bytes.byteLength} bytes exceeds maxRecordBytes=${this.maxRecordBytes} (page ${p.index})`);
      p.buffer.push(rec.bytes);
      p.bufferedBytes += rec.bytes.byteLength;
      this.totalBuffered += rec.bytes.byteLength;
      this.kick();
    }
  }

  handleReadFailure(p: PageState, stream: PageStream | undefined, err: unknown): void {
    if (this.cleanup !== 'active' || this.failedError) {
      this.releaseStream(p);
      return;
    }
    if (err instanceof SnapshotExpiredError
      || err instanceof SnapshotInconsistencyError
      || err instanceof ProtocolError) {
      this.releaseStream(p);
      this.failTerminal(err);
      return;
    }
    if (stream) void stream.cancel().catch(() => undefined);
    this.releaseStream(p);
    p.status = 'failed';
    p.error = err;
    this.kick();
  }

  /**
   * 前页失败后的恢复：在重试预算内从页首重开流，先重读并核对已递交前缀
   * （条数 + 带长度定界的摘要），再核对下一游标；全部一致才继续拼接，
   * 否则报告快照不一致并终止。已递交的记录不会再次交给应用。
   */
  async recoverFront(p: PageState): Promise<void> {
    // 丢弃未递交的缓冲记录：重读会在已核对的前缀之后重新拿到它们。
    this.totalBuffered -= p.bufferedBytes;
    p.buffer = [];
    p.bufferedBytes = 0;
    while (this.cleanup === 'active' && !this.failedError) {
      if (p.retries >= this.retryBudget) {
        this.failTerminal(new RetryExhaustedError(
          `page ${p.index} exhausted retry budget (${this.retryBudget}); last error: ${String(p.error)}`));
        return;
      }
      p.retries += 1;
      while (this.inFlight >= this.maxInFlight && this.cleanup === 'active' && !this.failedError)
        await this.waitForChange();
      if (this.cleanup !== 'active' || this.failedError) return;
      p.streamCounted = true;
      this.inFlight += 1;
      let stream: PageStream | undefined;
      try {
        stream = await this.adapter.open(p.cursor);
        const header = await stream.header();
        if (this.snapshotId === null) this.snapshotId = header.snapshotId;
        else if (header.snapshotId !== this.snapshotId)
          throw new SnapshotInconsistencyError(
            `snapshot identity changed from ${this.snapshotId} to ${header.snapshotId} on retry of page ${p.index}`);
        if (p.headerKnown && header.nextCursor !== p.nextCursor)
          throw new SnapshotInconsistencyError(
            `next cursor changed across retry of page ${p.index}: ${p.nextCursor} -> ${header.nextCursor}`);
        p.nextCursor = header.nextCursor;
        p.headerKnown = true;
        // 重读已递交前缀并核对条数与摘要
        const verify = createHash('sha256');
        let skipped = 0;
        while (skipped < p.deliveredCount) {
          const rec = await stream.read();
          if (rec.done)
            throw new SnapshotInconsistencyError(
              `page ${p.index} replay ended after ${skipped} records, but ${p.deliveredCount} were already delivered`);
          if (rec.bytes.byteLength > this.maxRecordBytes)
            throw new ProtocolError(
              `record of ${rec.bytes.byteLength} bytes exceeds maxRecordBytes=${this.maxRecordBytes} (page ${p.index} replay)`);
          updateRecordDigest(verify, rec.bytes);
          skipped += 1;
        }
        const expectedHex = p.deliveredDigest.copy().digest('hex');
        const actualHex = verify.digest('hex');
        if (actualHex !== expectedHex)
          throw new SnapshotInconsistencyError(
            `page ${p.index} replay prefix digest mismatch (delivered ${expectedHex}, replayed ${actualHex})`);
        // 前缀核对通过：恢复正常读取，后续记录为新记录
        p.stream = stream;
        p.status = 'reading';
        p.error = undefined;
        this.kick();
        void this.readToEnd(p, stream).catch(err => this.handleReadFailure(p, stream, err));
        return;
      } catch (err) {
        if (stream) { try { await stream.cancel(); } catch { /* 忽略 */ } }
        this.releaseStream(p);
        if (this.cleanup !== 'active' || this.failedError) return;
        if (err instanceof SnapshotExpiredError
          || err instanceof SnapshotInconsistencyError
          || err instanceof ProtocolError) {
          this.failTerminal(err);
          return;
        }
        p.error = err;
        // 暂时性故障：消耗一次重试预算后继续循环
      }
    }
  }

  completePage(p: PageState): void {
    this.completedRing.push({
      index: p.index,
      cursor: p.cursor,
      nextCursor: p.nextCursor,
      recordCount: p.deliveredCount,
      digestHex: p.deliveredDigest.copy().digest('hex'),
    });
    if (this.completedRing.length > this.ringSize) {
      this.completedRing.shift();
      this.ringDropped += 1;
    }
    this.pages.shift();
    if (p.nextCursor === null) this.tailExhausted = true;
    else this.tailCursor = p.nextCursor;
    this.kick();
  }

  /** 最早仍需读取的页；其余页必须为它保留 maxRecordBytes 的空间。 */
  readingFrontIndex(): number {
    for (let i = 0; i < this.pages.length; i++) {
      const p = this.pages[i];
      if (!p.ended && p.status !== 'failed') return i;
    }
    return -1;
  }

  canBufferFor(p: PageState): boolean {
    const idx = this.pages.indexOf(p);
    const frontIdx = this.readingFrontIndex();
    const reserve = frontIdx !== -1 && idx > frontIdx ? this.maxRecordBytes : 0;
    return this.totalBuffered + this.reservedBytes + this.maxRecordBytes
      <= this.cacheBudgetBytes - reserve;
  }

  releaseStream(p: PageState): void {
    if (p.streamCounted) {
      p.streamCounted = false;
      this.inFlight -= 1;
    }
    p.stream = undefined;
  }

  failTerminal(err: Error): void {
    if (this.failedError) return;
    this.failedError = err;
    this.kick();
    void this.close();
  }

  waitForChange(): Promise<void> {
    return new Promise(resolve => this.waiters.push(resolve));
  }
}
