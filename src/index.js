/**
 * feedback-message-broker — public module entry.
 *
 * A small in-memory publish/subscribe message broker whose headline feature is
 * cutoff-scoped clearing of ONE subscription's backlog while producers keep
 * publishing and consumers keep claiming:
 *
 * - `clearBacklog(subscriptionId, { requestId, batchSize })` snapshots the
 *   topic's publish sequence at acceptance (`cutoff`) and clears only that
 *   subscription's entries with `seq <= cutoff`, in optional batches.
 * - Messages after the cutoff stay claimable throughout.
 * - Already-claimed messages are acked normally; a failed nack or lease expiry
 *   of an in-scope claim settles the message as `cleared` instead of requeuing.
 * - Repeating a `requestId` replays the original cutoff and result.
 * - Clearing is per subscription; other subscriptions still receive the same
 *   published messages.
 *
 * @module feedback-message-broker
 */

export { MessageBroker, createBroker, EntryState, ClearStatus } from './broker.js';
export { ManualClock } from './clock.js';
export {
  BrokerError,
  SubscriptionNotFoundError,
  SubscriptionExistsError,
  ClearRequestNotFoundError,
  ClearRequestConflictError,
  ClaimNotFoundError,
  InvalidOptionError,
  InvalidTopicError,
} from './errors.js';

export { default } from './broker.js';
