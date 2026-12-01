/**
 * temp-queue-grace-rebuild — public module entry (CODE-217).
 *
 * Temporary named queues keep a short idle grace window after the last
 * subscriber leaves so a client switching connections can reconnect and take
 * back the preserved backlog. Same-name creations are distinct generations;
 * waiting pulls receive a closed result when the grace window exhausts; a new
 * same-name queue can be created immediately; and the old generation's
 * publish receipts, unsubscribe acknowledgements and reclamation callbacks
 * are routed through a controllable callback plane and never touch the new
 * generation.
 *
 * @example
 * import { QueueManager, ManualScheduler, ManualDelivery } from './src/index.js';
 *
 * const scheduler = new ManualScheduler();
 * const manager = new QueueManager({ graceMs: 100, scheduler });
 * const queue = manager.createQueue('jobs');
 * queue.publish({ id: 1 });
 * const sub = queue.subscribe({ id: 'conn-1' });
 * await sub.unsubscribe();          // last subscriber leaves -> grace armed
 * scheduler.advance(50);
 * queue.subscribe({ id: 'conn-2' }); // reconnect within grace -> reclaim revoked
 * const result = await queue.get();  // { outcome: 'message', message: {...} }
 *
 * @module temp-queue
 */

export { QueueManager, createQueueManager, validateQueueName, DEFAULT_GRACE_MS } from './queue-manager.js';
export {
  QueueInstance,
  QueueState,
  QueuePhase,
  CloseReason,
  GetOutcome,
} from './queue-instance.js';
export { Subscription } from './subscription.js';
export { CallbackRouter } from './callback-router.js';
export { RealScheduler, ManualScheduler } from './scheduler.js';
export { MicrotaskDelivery, ImmediateDelivery, ManualDelivery } from './delivery.js';
export {
  QueueManagerError,
  ErrorCodes,
  InvalidOptionError,
  InvalidQueueNameError,
  QueueClosedError,
  SubscriptionExistsError,
  SubscriptionNotFoundError,
} from './errors.js';

export { default } from './queue-manager.js';
