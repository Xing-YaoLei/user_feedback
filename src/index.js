/**
 * @pro213/batch-broker
 *
 * Batch message broker with per-item acknowledgment/rejection, lease-deadline
 * redelivery with fresh credentials, credential fencing across workers,
 * original-order reassembly and durable restart recovery.
 *
 * @example
 * ```js
 * import { Broker, ManualClock, JsonFileStore } from './src/index.js';
 *
 * const clock = new ManualClock(0);
 * const broker = new Broker({ clock, leaseMs: 1000 });
 *
 * const batch = broker.publishBatch(['first', 'second', 'third']);
 * const claimed = broker.claimBatch({ maxItems: 3 });
 *
 * broker.ack(claimed.items[0].credential); // first processed
 * broker.ack(claimed.items[2].credential); // third processed
 *
 * clock.advance(1000);                      // second's deadline arrives
 * const again = broker.claimBatch({ maxItems: 10 });
 * // again.items === [ { batchId: batch.batchId, position: 1, ..., credential: <new> } ]
 * broker.ack(again.items[0].credential);    // confirm the redelivered second
 * ```
 */

import { Broker } from './broker.js';

export { Broker };
export default Broker;
export { BrokerError, ErrorCode } from './errors.js';
export { SystemClock, ManualClock } from './clock.js';
export { MemoryStore, JsonFileStore } from './store.js';

/**
 * Factory helper — equivalent to `new Broker(options)`.
 * @param {ConstructorParameters<typeof Broker>[0]} [options]
 * @returns {Broker}
 */
export function createBroker(options) {
  return new Broker(options);
}
