import {
  isSharedSubscriptionFilter,
  isValidFilter,
  isValidTopic,
  matchFilter,
  parseSharedFilter,
} from './match.ts';
import type {
  AdvanceTimeInput,
  Delivery,
  PublishInput,
  QoS,
  RouterInput,
  RouterSnapshot,
  SharedMemberOnlineInput,
  SharedMemberQuotaInput,
  SharedMemberUpdateInput,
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
  /** Full filter text as subscribed, including the `$share/<group>/` prefix for shared subscriptions. */
  filter: string;
  /** Shared group name, or null for an ordinary subscription. */
  group: string | null;
  /** Underlying topic filter used for matching (equal to `filter` for ordinary subscriptions). */
  topicFilter: string;
  qos: QoS;
  retainAsPublished: boolean;
  subscriptionIds: number[];
}

interface SharedMemberState {
  online: boolean;
  /** Remaining shared allowance; null means unlimited. */
  quota: number | null;
}

interface SharedCursor {
  group: string;
  filter: string;
  lastClientId: string | null;
}

/**
 * MQTT 5 routing kernel with retained-message and shared-subscription
 * semantics.
 *
 * Each `process` call handles exactly one event atomically: a publish updates
 * the retained store and computes live routing as one unit; a subscribe
 * replaces the filter's options and (per Retain Handling) replays the
 * retained snapshot taken at that moment.
 *
 * Shared subscriptions (`$share/<group>/<filter>`) are settled separately from
 * ordinary ones: for every matching (group, filter) combination exactly one
 * eligible member is chosen by round-robin from a per-combination cursor, and
 * the choice deducts one unit of that member's shared allowance.
 */
export class MqttRouter {
  #now = 0;
  #retained = new Map<string, StoredRetained>();
  #clients = new Map<string, Map<string, Subscription>>();
  /** Shared-member availability/allowance, kept independent of subscriptions. */
  #sharedMembers = new Map<string, SharedMemberState>();
  /** Per group+filter later selection cursors. */
  #sharedCursors = new Map<string, SharedCursor>();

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

  /** Shared-member state for a client, or undefined when it never joined a shared group. */
  sharedMember(clientId: string): { online: boolean; quota: number | null } | undefined {
    const m = this.#sharedMembers.get(clientId);
    return m ? { online: m.online, quota: m.quota } : undefined;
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
      case 'sharedMemberUpdate':
        return this.#onSharedMemberUpdate(input);
      case 'sharedMemberOnline':
        return this.#onSharedMemberUpdate({ type: 'sharedMemberUpdate', clientId: input.clientId, online: input.online });
      case 'sharedMemberQuota':
        return this.#onSharedMemberUpdate({ type: 'sharedMemberUpdate', clientId: input.clientId, quota: input.quota });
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

    // 2. Ordinary subscriptions: per client, collect all matching non-shared
    //    filters, group them by the final RETAIN bit derived from each filter's
    //    Retain As Published, and emit exactly one message per group.
    const deliveries: Delivery[] = [];
    for (const [clientId, subs] of this.#clients) {
      const groups = new Map<boolean, Subscription[]>();
      for (const sub of subs.values()) {
        if (sub.group !== null) continue; // shared handled separately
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

    // 3. Shared subscriptions: for every matching (group, filter) combination,
    //    settle exactly one member. Combinations are settled in group-name then
    //    filter order, and each selection advances that combination's cursor and
    //    deducts one unit of the selected member's allowance.
    for (const combo of this.#sharedCombos()) {
      if (!matchFilter(combo.filter, e.topic)) continue;
      const selected = this.#selectSharedMember(combo);
      if (!selected) continue;
      deliveries.push({
        clientId: selected.clientId,
        topic: e.topic,
        payload: e.payload,
        qos: Math.min(e.qos, selected.sub.qos) as QoS,
        retain: selected.sub.retainAsPublished ? e.retain : false,
        subscriptionIds: [...selected.sub.subscriptionIds],
        matchedFilters: [combo.filter],
        source: 'live',
        sharedGroup: combo.group,
      });
    }
    return deliveries;
  }

  // ------------------------------------------------------ shared subscriptions

  /**
   * Every (group, underlying filter) combination currently subscribed by at
   * least one client, sorted by group name then filter text so settlement order
   * is deterministic. Members are later filtered/rotated per combination.
   */
  #sharedCombos(): Array<{ group: string; filter: string; members: Array<{ clientId: string; sub: Subscription }> }> {
    const combos = new Map<string, { group: string; filter: string; members: Array<{ clientId: string; sub: Subscription }> }>();
    for (const [clientId, subs] of this.#clients) {
      for (const sub of subs.values()) {
        if (sub.group === null) continue;
        const key = comboKey(sub.group, sub.topicFilter);
        let combo = combos.get(key);
        if (!combo) {
          combo = { group: sub.group, filter: sub.topicFilter, members: [] };
          combos.set(key, combo);
        }
        combo.members.push({ clientId, sub });
      }
    }
    return [...combos.values()].sort(
      (a, b) => (a.group < b.group ? -1 : a.group > b.group ? 1 : a.filter < b.filter ? -1 : a.filter > b.filter ? 1 : 0),
    );
  }

  /**
   * Round-robin selection for one combination: members are ordered by client
   * ID, the search starts strictly after the previously selected client ID
   * (wrapping around), and offline or quota-exhausted members are skipped.
   * Selecting a member deducts one unit of its allowance (unless unlimited) and
   * records it as the new cursor. Returns null when no member is eligible.
   */
  #selectSharedMember(
    combo: { group: string; filter: string; members: Array<{ clientId: string; sub: Subscription }> },
  ): { clientId: string; sub: Subscription } | null {
    const members = [...combo.members].sort((a, b) => (a.clientId < b.clientId ? -1 : a.clientId > b.clientId ? 1 : 0));
    const cursor = this.#sharedCursors.get(comboKey(combo.group, combo.filter));
    const last = cursor?.lastClientId ?? null;

    let start = 0;
    if (last !== null) {
      // First member strictly greater than the previous selection; wrap to 0.
      start = members.findIndex((m) => m.clientId > last);
      if (start < 0) start = 0;
    }

    const n = members.length;
    for (let offset = 0; offset < n; offset++) {
      const member = members[(start + offset) % n]!;
      const state = this.#sharedMembers.get(member.clientId);
      // A member without recorded state is treated as online with no quota.
      if (!state || !state.online) continue;
      if (state.quota !== null && state.quota <= 0) continue;

      if (state.quota !== null) state.quota -= 1;
      if (!cursor) {
        this.#sharedCursors.set(comboKey(combo.group, combo.filter), {
          group: combo.group,
          filter: combo.filter,
          lastClientId: member.clientId,
        });
      } else {
        cursor.lastClientId = member.clientId;
      }
      return member;
    }
    return null;
  }

  // -------------------------------------------------------------- subscribe

  #onSubscribe(e: SubscribeInput): Delivery[] {
    const shared = parseSharedFilter(e.filter);
    if (shared === null) {
      // Anything carrying the `$share/` prefix must be well-formed; a missing
      // prefix falls back to ordinary filter validation.
      if (isSharedSubscriptionFilter(e.filter)) {
        throw new Error(`invalid shared topic filter: ${JSON.stringify(e.filter)}`);
      }
      if (!isValidFilter(e.filter)) throw new Error(`invalid topic filter: ${JSON.stringify(e.filter)}`);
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
      group: shared ? shared.group : null,
      topicFilter: shared ? shared.filter : e.filter,
      qos: e.qos,
      retainAsPublished: e.retainAsPublished,
      subscriptionIds: [...(e.subscriptionIds ?? [])],
    };
    subs.set(e.filter, sub);

    // A client joining a shared group for the first time starts online with
    // unlimited allowance; an existing member update is preserved.
    if (shared && !this.#sharedMembers.has(e.clientId)) {
      this.#sharedMembers.set(e.clientId, { online: true, quota: null });
    }

    // A shared subscription never replays history: retained messages are only
    // delivered through ordinary subscriptions.
    if (shared) return [];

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

  // -------------------------------------------------------- shared members

  #onSharedMemberUpdate(e: SharedMemberUpdateInput): Delivery[] {
    if (e.quota !== undefined && e.quota !== null && !(Number.isFinite(e.quota) && e.quota >= 0)) {
      throw new Error(`invalid shared quota: ${e.quota}`);
    }
    let state = this.#sharedMembers.get(e.clientId);
    if (!state) {
      state = { online: true, quota: null };
      this.#sharedMembers.set(e.clientId, state);
    }
    if (e.online !== undefined) {
      if (typeof e.online !== 'boolean') throw new Error(`invalid shared online flag: ${e.online}`);
      state.online = e.online;
    }
    if (e.quota !== undefined) state.quota = e.quota;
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
      sharedMembers: [...this.#sharedMembers.entries()].map(([clientId, m]) => ({
        clientId,
        online: m.online,
        quota: m.quota,
      })),
      sharedCursors: [...this.#sharedCursors.values()].map((c) => ({
        group: c.group,
        filter: c.filter,
        lastClientId: c.lastClientId,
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
        const shared = parseSharedFilter(s.filter);
        subs.set(s.filter, {
          filter: s.filter,
          group: shared ? shared.group : null,
          topicFilter: shared ? shared.filter : s.filter,
          qos: s.qos,
          retainAsPublished: s.retainAsPublished,
          subscriptionIds: [...s.subscriptionIds],
        });
      }
      router.#clients.set(c.clientId, subs);
    }
    for (const m of snapshot.sharedMembers ?? []) {
      router.#sharedMembers.set(m.clientId, { online: m.online, quota: m.quota });
    }
    for (const c of snapshot.sharedCursors ?? []) {
      router.#sharedCursors.set(comboKey(c.group, c.filter), {
        group: c.group,
        filter: c.filter,
        lastClientId: c.lastClientId,
      });
    }
    return router;
  }
}

function comboKey(group: string, filter: string): string {
  return `${group}\u0000${filter}`;
}
