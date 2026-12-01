/**
 * Shared test harness: wires a QueueManager to a deterministic manual
 * scheduler and a manual callback delivery queue, and records an ordered
 * trace of lifecycle events and delivered generation-scoped callbacks.
 */

import { QueueManager, ManualScheduler, ManualDelivery, MicrotaskDelivery } from '../src/index.js';

/**
 * Create a fully controlled harness.
 *
 * @param {object} [options]
 * @param {number} [options.graceMs=100]
 * @param {number} [options.start=0]
 * @param {ManualScheduler} [options.scheduler] Inject an existing scheduler.
 * @param {ManualDelivery} [options.delivery] Inject an existing delivery.
 * @param {object} [options.managerOptions] Extra QueueManager options
 *        (e.g. `onReclaim`, `receiptAdapter`).
 * @returns {{
 *   manager: QueueManager,
 *   sched: ManualScheduler,
 *   delivery: ManualDelivery,
 *   trace: string[],
 *   reclaimInfos: Array<object>,
 * }}
 */
export function createHarness(options = {}) {
  const sched = options.scheduler ?? new ManualScheduler(options.start ?? 0);
  const delivery = options.delivery ?? new MicrotaskDelivery();
  const trace = [];
  /** @type {Array<object>} */
  const reclaimInfos = [];

  const manager = new QueueManager({
    graceMs: options.graceMs ?? 100,
    scheduler: sched,
    delivery,
    ...(options.managerOptions ?? {}),
    onReclaim: (info) => {
      reclaimInfos.push(info);
      if (options.managerOptions?.onReclaim) {
        return options.managerOptions.onReclaim(info);
      }
    },
  });

  manager.on('queue:created', (snapshot) => {
    trace.push(`lifecycle:created:${snapshot.name}#g${snapshot.generation}`);
  });
  manager.on('queue:closed', (snapshot) => {
    trace.push(`lifecycle:closed:${snapshot.name}#g${snapshot.generation}:${snapshot.closeReason}`);
  });
  manager.on('callback:delivered', (record) => {
    trace.push(`callback:${record.kind}:${record.name}#g${record.generation}`);
  });

  return { manager, sched, delivery, trace, reclaimInfos };
}

/** Yield to all pending microtasks (and one timer-phase turn). */
export function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Create a controlled deferred. */
export function deferred() {
  /** @type {() => void} */
  let resolve;
  /** @type {(reason?: unknown) => void} */
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Attach a small event log to a queue instance.
 * @param {import('../src/queue-instance.js').QueueInstance} queue
 * @returns {Array<{event:string, [key:string]: unknown}>}
 */
export function watchQueue(queue) {
  /** @type {Array<{event:string, [key:string]: unknown}>} */
  const log = [];
  const events = [
    'subscribe',
    'unsubscribe',
    'unsubscribe:ack',
    'grace:armed',
    'grace:cancelled',
    'publish',
    'publish:receipt',
    'subscription:error',
    'closed',
  ];
  for (const event of events) {
    queue.on(event, (payload) => {
      log.push({ event, payload });
    });
  }
  return log;
}

/**
 * Flush the manual delivery queue and then let promise reactions settle.
 * @param {ManualDelivery} delivery
 */
export async function flushCallbacks(delivery) {
  delivery.flush();
  await tick();
}

/** Simple seeded PRNG (mulberry32) for deterministic interleaving tests. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function random() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
