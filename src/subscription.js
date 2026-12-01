/**
 * Subscription handle for one connected consumer on one queue generation.
 *
 * A subscription is the unit that drives the idle-grace count: the grace
 * timer is armed only when the last active subscription leaves
 * (`unsubscribe()`). The handle is also an `EventEmitter`:
 *
 * - `message` — emitted for every message pushed to this subscription by the
 *   competing push pump (only subscriptions with a `message` listener /
 *   `handler` receive pushes).
 * - `closed` — emitted once when the owning queue instance ends, with the
 *   closure result.
 *
 * @module temp-queue/subscription
 */

import { EventEmitter } from 'node:events';

export class Subscription extends EventEmitter {
  /**
   * @param {import('./queue-instance.js').QueueInstance} queue Owning instance.
   * @param {string} subscriptionId Caller-stable or generated subscription id.
   * @param {object} [options]
   * @param {(message: object, subscription: Subscription) => void} [options.handler]
   *        Optional push handler; installed as a `message` listener.
   * @param {number} [options.createdAt] Acceptance timestamp.
   */
  constructor(queue, subscriptionId, options = {}) {
    super();
    this.setMaxListeners(0); // a consumer may attach several `message` listeners
    this.setMaxListeners(0); // a consumer may attach several listeners safely
    /** Owning queue instance (generation-bound). */
    this.queue = queue;
    /** Queue name (mirror for convenience / logs). */
    this.name = queue.name;
    /** Generation of the owning queue instance. */
    this.generation = queue.generation;
    /** Stable subscription identity within the instance. */
    this.id = subscriptionId;
    /** Time the subscription was accepted. */
    this.createdAt = options.createdAt ?? queue.scheduler.now();
    /** Whether the subscription is still active. */
    this.active = true;
    /** Number of messages pushed to this subscription. */
    this.delivered = 0;

    if (typeof options.handler === 'function') {
      // Errors thrown by the handler propagate through `emit('message')` into
      // the queue's pump, which requeues the message and reports
      // `subscription:error`.
      this.on('message', (message) => options.handler(message, this));
    }
  }

  /**
   * Leave the queue. The state transition (removal + possible grace arming)
   * happens synchronously; the returned promise resolves after the
   * unsubscribe acknowledgement callback has been delivered through the
   * manager's callback plane.
   *
   * @returns {Promise<import('./queue-instance.js').UnsubscribeResult>}
   */
  unsubscribe() {
    return this.queue.unsubscribe(this.id);
  }

  /**
   * Snapshot of the subscription for observability.
   * @returns {{id:string, name:string, generation:number, active:boolean,
   *   createdAt:number, delivered:number}}
   */
  snapshot() {
    return {
      id: this.id,
      name: this.name,
      generation: this.generation,
      active: this.active,
      createdAt: this.createdAt,
      delivered: this.delivered,
    };
  }
}
