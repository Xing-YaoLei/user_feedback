import { parentPort, workerData } from 'node:worker_threads';
import { SharedDedup, type RegisterResult } from '../../src/dedup.ts';

/**
 * 测试用 Worker：附加到共享去重窗，按主线程指令登记消息。
 * 支持在协议中间点（afterAdvanceHigh / midRecycle / beforeAcceptValidate）
 * 通过 Atomics.wait 确定性暂停，由主线程放行，用于构造精确的交错场景。
 */

const { sab, control } = workerData as { sab: SharedArrayBuffer; control: SharedArrayBuffer };
const dd = SharedDedup.attach(sab);
const flags = new Int32Array(control); // [0] 暂停门 [1] 停止标志
const gate = new Int32Array(control, 0, 1);

type Phase = 'afterAdvanceHigh' | 'midRecycle' | 'beforeAcceptValidate';
let armedPhase: Phase | null = null;

function maybePause(phase: Phase): void {
  if (armedPhase !== phase) return;
  armedPhase = null; // 只暂停一次
  Atomics.store(gate, 0, 0);
  parentPort!.postMessage({ type: 'paused', phase });
  Atomics.wait(gate, 0, 0); // 主线程写 1 并 notify 后恢复
}

dd.setHooks({
  afterAdvanceHigh: () => maybePause('afterAdvanceHigh'),
  midRecycle: () => maybePause('midRecycle'),
  beforeAcceptValidate: () => maybePause('beforeAcceptValidate'),
});

parentPort!.on('message', (msg: any) => {
  if (msg.cmd === 'arm') {
    armedPhase = msg.phase;
    return;
  }
  if (msg.cmd === 'register') {
    const result = dd.register(msg.sessionId, msg.seq32);
    parentPort!.postMessage({ type: 'result', id: msg.id, result });
    return;
  }
  if (msg.cmd === 'batch') {
    const results: RegisterResult[] = [];
    for (const item of msg.items as Array<{ sessionId?: number; seq32: number }>) {
      const sid = msg.useLiveSession ? dd.sessionId : item.sessionId!;
      results.push(dd.register(sid, item.seq32));
    }
    parentPort!.postMessage({ type: 'batchResult', id: msg.id, results });
    return;
  }
  if (msg.cmd === 'run') {
    // 持续登记（使用实时会话 id），直到主线程置停止标志；
    // 保证主线程的会话换代一定落在登记过程中，消除计时竞态。
    const results: RegisterResult[] = [];
    const base = msg.workerIndex as number;
    const step = msg.workerCount as number;
    for (let i = 0; ; i++) {
      if ((i & 1023) === 0 && Atomics.load(flags, 1) !== 0) break;
      results.push(dd.register(dd.sessionId, (base + i * step) >>> 0));
    }
    parentPort!.postMessage({ type: 'batchResult', id: msg.id, results });
    return;
  }
});

parentPort!.postMessage({ type: 'ready' });
