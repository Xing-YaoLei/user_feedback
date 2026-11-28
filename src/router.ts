import { isValidFilter, isValidTopic, matchFilter } from './match.ts';
import type {
  AdvanceTimeInput,
  Delivery,
  PublishInput,
  QoS,
  RouterInput,
  RouterSnapshot,
  SubscribeInput,
  UnsubscribeInput,
} from './types.ts';

interface StoredRetained {
  topic: string;
  payload: Uint8Array;
  qos: QoS;
  /** Absolute logical expiry time (seconds), or null when the message never expires. */
  expiryAt: number | null;
}

interface Subscription {
  filter: string;
  qos: QoS;
  retainAsPublished: boolean;
  subscriptionIds: number[];
}

/**
 * MQTT 5 non-shared subscription routing kernel.
 *
 * Each `process` call handles exactly one event atomically: a publish updates
 * the retained store and computes live routing as one unit; a subscribe
 * replaces the filter's options and (per Retain Handling) replays the
 * retained snapshot taken at that moment.
 */
export class MqttRouter {
  #now = 0;
  #retained = new Map<string, StoredRetained>();
  #clients = new Map<string, Map<string, Subscription>>();

  /** Current logical time in seconds. */
  get now(): number {
    return this.#now;
  }

  /** Topics currently holding an unexpired retained message (sorted). */
  get retainedTopics(): string[] {
    return [...this.#retained.entries()]
      .filter(([, r]) => !this.#isExpired(r))
      .map(([topic]) => topic)
      .sort();
  }

  process(input: RouterInput): Delivery[] {
    switch (input.type) {
      case 'publish':
        return this.#onPublish(input);
      case 'subscribe':
        return this.#onSubscribe(input);
      case 'unsubscribe':
        return this.#onUnsubscribe(input);
      case 'advanceTime':
        return this.#onAdvanceTime(input);
    }
  }

  /** Convenience: process a batch of events, concatenating deliveries in order. */
  processAll(inputs: Iterable<RouterInput>): Delivery[] {
    const out: Delivery[] = [];
    for (const input of inputs) out.push(...this.process(input));
    return out;
  }

  // ---------------------------------------------------------------- publish

  #onPublish(e: PublishInput): Delivery[] {
    if (!isValidTopic(e.topic)) {
      throw new Error(`invalid publish topic: ${JSON.stringify(e.topic)}`);
    }
    if (e.expiryInterval !== undefined && !(e.expiryInterval >= 0)) {
      throw new Error(`invalid expiry interval: ${e.expiryInterval}`);
    }

    // 1. Retained-store update, part of the same atomic step as routing.
    //    A retained publish with an empty payload deletes the stored value but
    //    still participates in live routing below.
    if (e.retain) {
      if (e.payload.length === 0) {
        this.#retained.delete(e.topic);
      } else {
        this.#retained.set(e.topic, {
          topic: e.topic,
          payload: e.payload,
          qos: e.qos,
          expiryAt: e.expiryInterval === undefined ? null : this.#now + e.expiryInterval,
        });
      }
    }

    // 2. Live routing: per client, collect all matching filters, group them by
    //    the final RETAIN bit derived from each filter's Retain As Published,
    //    and emit exactly one message per group.
    const deliveries: Delivery[] = [];
    for (const [clientId, subs] of this.#clients) {
      const groups = new Map<boolean, Subscription[]>();
      for (const sub of subs.values()) {
        if (!matchFilter(sub.filter, e.topic)) continue;
        const finalRetain = sub.retainAsPublished ? e.retain : false;
        const group = groups.get(finalRetain);
        if (group) group.push(sub);
        else groups.set(finalRetain, [sub]);
      }
      for (const [finalRetain, group] of groups) {
        deliveries.push({
          clientId,
          topic: e.topic,
          payload: e.payload,
          qos: Math.min(e.qos, Math.max(...group.map((s) => s.qos))) as QoS,
          retain: finalRetain,
          subscriptionIds: group.flatMap((s) => s.subscriptionIds),
          matchedFilters: group.map((s) => s.filter),
          source: 'live',
        });
      }
    }
    return deliveries;
  }

  // -------------------------------------------------------------- subscribe

  #onSubscribe(e: SubscribeInput): Delivery[] {
    if (!isValidFilter(e.filter)) {
      throw new Error(`invalid topic filter: ${JSON.stringify(e.filter)}`);
    }
    let subs = this.#clients.get(e.clientId);
    if (!subs) {
      subs = new Map();
      this.#clients.set(e.clientId, subs);
    }
    // Replacing an existing filter is not a new subscription.
    const isNew = !subs.has(e.filter);
    const sub: Subscription = {
      filter: e.filter,
      qos: e.qos,
      retainAsPublished: e.retainAsPublished,
      subscriptionIds: [...(e.subscriptionIds ?? [])],
    };
    subs.set(e.filter, sub);

    // Retain Handling: 0 = always replay, 1 = replay only for a new filter,
    // 2 = never replay. A replacement must not re-trigger a replay under 1.
    const replay = e.retainHandling === 0 || (e.retainHandling === 1 && isNew);
    if (!replay) return [];

    // The snapshot uses only this filter's QoS and subscription identifiers,
    // RETAIN is set to 1, and expired retained messages are not re-sent.
    const deliveries: Delivery[] = [];
    for (const topic of [...this.#retained.keys()].sort()) {
      const r = this.#retained.get(topic)!;
      if (this.#isExpired(r)) {
        this.#retained.delete(topic);
        continue;
      }
      if (!matchFilter(e.filter, topic)) continue;
      deliveries.push({
        clientId: e.clientId,
        topic,
        payload: r.payload,
        qos: Math.min(r.qos, sub.qos) as QoS,
        retain: true,
        subscriptionIds: [...sub.subscriptionIds],
        matchedFilters: [e.filter],
        source: 'retained',
        ...(r.expiryAt !== null ? { expiryIntervalRemaining: r.expiryAt - this.#now } : {}),
      });
    }
    return deliveries;
  }

  // ------------------------------------------------------------ unsubscribe

  #onUnsubscribe(e: UnsubscribeInput): Delivery[] {
    const subs = this.#clients.get(e.clientId);
    if (!subs) return [];
    subs.delete(e.filter);
    if (subs.size === 0) this.#clients.delete(e.clientId);
    return [];
  }

  // ------------------------------------------------------------------- time

  #onAdvanceTime(e: AdvanceTimeInput): Delivery[] {
    if (!Number.isFinite(e.seconds) || e.seconds < 0) {
      throw new Error(`invalid time advance: ${e.seconds}`);
    }
    this.#now += e.seconds;
    for (const [topic, r] of this.#retained) {
      if (this.#isExpired(r)) this.#retained.delete(topic);
    }
    return [];
  }

  #isExpired(r: StoredRetained): boolean {
    return r.expiryAt !== null && this.#now >= r.expiryAt;
  }

  // -------------------------------------------------------- crash recovery

  /** Serializes the full kernel state (JSON-safe). */
  snapshot(): RouterSnapshot {
    return {
      now: this.#now,
      retained: [...this.#retained.values()].map((r) => ({
        topic: r.topic,
        payloadBase64: Buffer.from(r.payload).toString('base64'),
        qos: r.qos,
        expiryAt: r.expiryAt,
      })),
      clients: [...this.#clients.entries()].map(([clientId, subs]) => ({
        clientId,
        subscriptions: [...subs.values()].map((s) => ({
          filter: s.filter,
          qos: s.qos,
          retainAsPublished: s.retainAsPublished,
          subscriptionIds: [...s.subscriptionIds],
        })),
      })),
    };
  }

  /** Rebuilds a kernel from a snapshot, e.g. after a crash/restart. */
  static restore(snapshot: RouterSnapshot): MqttRouter {
    const router = new MqttRouter();
    router.#now = snapshot.now;
    for (const r of snapshot.retained) {
      router.#retained.set(r.topic, {
        topic: r.topic,
        payload: new Uint8Array(Buffer.from(r.payloadBase64, 'base64')),
        qos: r.qos,
        expiryAt: r.expiryAt,
      });
    }
    for (const c of snapshot.clients) {
      const subs = new Map<string, Subscription>();
      for (const s of c.subscriptions) {
        subs.set(s.filter, {
          filter: s.filter,
          qos: s.qos,
          retainAsPublished: s.retainAsPublished,
          subscriptionIds: [...s.subscriptionIds],
        });
      }
      router.#clients.set(c.clientId, subs);
    }
    return router;
  }
}
