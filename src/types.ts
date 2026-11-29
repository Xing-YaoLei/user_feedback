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

/**
 * Updates a shared-subscription member's availability and/or receive allowance.
 *
 * Members are identified by client ID, independently of their subscriptions:
 * the state survives unsubscribe/re-subscribe and is part of the snapshot.
 * `online` defaults to true and `quota` defaults to unlimited when a client
 * first joins a shared group. Members that are offline or out of quota are
 * skipped by shared selection; normal subscriptions are unaffected.
 */
export interface SharedMemberUpdateInput {
  type: 'sharedMemberUpdate';
  clientId: string;
  /** Omitted leaves the current online flag unchanged. */
  online?: boolean;
  /**
   * Absolute remaining number of shared deliveries this member may still
   * receive. `null` restores unlimited allowance; omitted leaves it unchanged.
   */
  quota?: number | null;
}

/** Convenience alias: update only a shared member's online flag. */
export interface SharedMemberOnlineInput {
  type: 'sharedMemberOnline';
  clientId: string;
  online: boolean;
}

/** Convenience alias: update only a shared member's remaining allowance. */
export interface SharedMemberQuotaInput {
  type: 'sharedMemberQuota';
  clientId: string;
  quota: number | null;
}

export type SharedMemberEvent =
  | SharedMemberUpdateInput
  | SharedMemberOnlineInput
  | SharedMemberQuotaInput;

export type RouterInput =
  | PublishInput
  | SubscribeInput
  | UnsubscribeInput
  | AdvanceTimeInput
  | SharedMemberEvent;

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
  /** Shared group that selected this client, when the delivery came from a shared subscription. */
  sharedGroup?: string;
  /** Remaining Message Expiry Interval (seconds); present only on retained re-deliveries that carry an expiry. */
  expiryIntervalRemaining?: number;
}

export interface SubscriptionSnapshot {
  filter: string;
  qos: QoS;
  retainAsPublished: boolean;
  subscriptionIds: number[];
}

/** A shared-group selection cursor, keyed by group name + underlying filter. */
export interface SharedCursorSnapshot {
  group: string;
  filter: string;
  /** Client ID of the member selected by the most recent round; null before the first. */
  lastClientId: string | null;
}

/** Per-client shared-member availability and allowance. */
export interface SharedMemberSnapshot {
  clientId: string;
  online: boolean;
  /** Remaining shared allowance; null means unlimited. */
  quota: number | null;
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
  sharedMembers: SharedMemberSnapshot[];
  sharedCursors: SharedCursorSnapshot[];
}
