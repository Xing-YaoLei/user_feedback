import { Worker } from 'node:worker_threads';
import type { RegisterResult } from '../../src/dedup.ts';

type Phase = 'afterAdvanceHigh' | 'midRecycle' | 'beforeAcceptValidate';

interface Pending {
  resolve: (msg: any) => void;
  reject: (err: unknown) => void;
}

/** 主线程侧 Worker 驱动：ready 握手、RPC、暂停点等待与放行、终止。 */
export class DedupWorker {
  private readonly worker: Worker;
  private readonly gate: Int32Array;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly pausedBuffer: string[] = [];
  private readonly pausedWaiters: Array<(phase: string) => void> = [];
  private readonly readyPromise: Promise<void>;

  constructor(sab: SharedArrayBuffer) {
    const control = new SharedArrayBuffer(16);
    this.gate = new Int32Array(control); // [0] 暂停门 [1] 停止标志
    this.worker = new Worker(new URL('./dedup-worker.ts', import.meta.url), {
      workerData: { sab, control },
    });
    let readyResolve!: () => void;
    let readyReject!: (err: unknown) => void;
    this.readyPromise = new Promise((res, rej) => {
      readyResolve = res;
      readyReject = rej;
    });
    this.worker.on('message', (msg: any) => {
      if (msg.type === 'ready') {
        readyResolve();
        return;
      }
      if (msg.type === 'paused') {
        const waiter = this.pausedWaiters.shift();
        if (waiter) waiter(msg.phase);
        else this.pausedBuffer.push(msg.phase);
        return;
      }
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        p.resolve(msg);
      }
    });
    this.worker.on('error', (err) => {
      readyReject(err);
      this.failAll(err);
    });
    this.worker.on('exit', (code) => {
      this.failAll(new Error(`worker exited (code ${code})`));
    });
  }

  private failAll(err: unknown): void {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  ready(): Promise<void> {
    return this.readyPromise;
  }

  /** 让 Worker 在下一次经过指定协议阶段时暂停（仅一次）。 */
  arm(phase: Phase): void {
    this.worker.postMessage({ cmd: 'arm', phase });
  }

  register(sessionId: number, seq32: number): Promise<RegisterResult> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: (m) => resolve(m.result), reject });
      this.worker.postMessage({ cmd: 'register', id, sessionId, seq32 });
    });
  }

  batch(items: Array<{ sessionId?: number; seq32: number }>, useLiveSession = false): Promise<RegisterResult[]> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: (m) => resolve(m.results), reject });
      this.worker.postMessage({ cmd: 'batch', id, items, useLiveSession });
    });
  }

  /** 让 Worker 持续登记（实时会话 id），直到调用 stopRun()。 */
  run(workerIndex: number, workerCount: number): Promise<RegisterResult[]> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: (m) => resolve(m.results), reject });
      this.worker.postMessage({ cmd: 'run', id, workerIndex, workerCount });
    });
  }

  /** 通知 Worker 停止 run 循环。 */
  stopRun(): void {
    Atomics.store(this.gate, 1, 1);
  }

  /** 等待 Worker 报告已进入暂停点。 */
  waitPaused(): Promise<string> {
    const buffered = this.pausedBuffer.shift();
    if (buffered !== undefined) return Promise.resolve(buffered);
    return new Promise((resolve) => this.pausedWaiters.push(resolve));
  }

  /** 放行被暂停的 Worker。 */
  release(): void {
    Atomics.store(this.gate, 0, 1);
    Atomics.notify(this.gate, 0);
  }

  async terminate(): Promise<void> {
    await this.worker.terminate();
  }
}
