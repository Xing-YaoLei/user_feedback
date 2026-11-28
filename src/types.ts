/**
 * Shared types for the MQTT 5 non-shared subscription routing kernel.
 *
 * The kernel consumes already-parsed events (no network framing here) and
 * produces per-client deliveries. Time is logical: it only moves forward via
 * `advanceTime` events, which drive Message Expiry of retained messages.
 */

export type QoS = 0 | 1 | 2;

/** MQTT 5 Retain Handling option on SUBSCRIBE. */
export type RetainHandling = 0 | 1 | 2;

/** A parsed PUBLISH. `expiryInterval` is the MQTT 5 Message Expiry Interval (seconds). */
export interface PublishInput {
  type: 'publish';
  topic: string;
  payload: Uint8Array;
  qos: QoS;
  retain: boolean;
  expiryInterval?: number;
}

/**
 * A single-filter subscription. Subscribing a filter the client already has
 * replaces the previous options for that filter (it is NOT a new subscription
 * for Retain Handling purposes).
 */
export interface SubscribeInput {
  type: 'subscribe';
  clientId: string;
  filter: string;
  qos: QoS;
  retainHandling: RetainHandling;
  retainAsPublished: boolean;
  subscriptionIds?: number[];
}

export interface UnsubscribeInput {
  type: 'unsubscribe';
  clientId: string;
  filter: string;
}

/** Advances the logical clock; expires retained messages whose interval elapsed. */
export interface AdvanceTimeInput {
  type: 'advanceTime';
  seconds: number;
}

export type RouterInput = PublishInput | SubscribeInput | UnsubscribeInput | AdvanceTimeInput;

/**
 * One outbound message for one client. `matchedFilters` explains which of the
 * client's filters contributed to this delivery. `subscriptionIds` keeps one
 * entry per matching filter occurrence (duplicates preserved).
 */
export interface Delivery {
  clientId: string;
  topic: string;
  payload: Uint8Array;
  qos: QoS;
  retain: boolean;
  subscriptionIds: number[];
  matchedFilters: string[];
  source: 'live' | 'retained';
  /** Remaining Message Expiry Interval (seconds); present only on retained re-deliveries that carry an expiry. */
  expiryIntervalRemaining?: number;
}

export interface SubscriptionSnapshot {
  filter: string;
  qos: QoS;
  retainAsPublished: boolean;
  subscriptionIds: number[];
}

/** JSON-serializable kernel state, usable for crash recovery. */
export interface RouterSnapshot {
  now: number;
  retained: Array<{
    topic: string;
    payloadBase64: string;
    qos: QoS;
    /** Absolute logical expiry time, or null for no expiry. */
    expiryAt: number | null;
  }>;
  clients: Array<{
    clientId: string;
    subscriptions: SubscriptionSnapshot[];
  }>;
}
