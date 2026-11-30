import type { MemberState, MemberUpdate, MergeDecision, NodeIdentity } from './types.ts';
import { TERMINAL_STATES } from './types.ts';

/**
 * Priority of states when incarnation and seq are equal.
 * Within one incarnation:
 *   - leave dominates dead, and both terminate the identity;
 *   - suspected dominates alive (same seq), so a suspicion is not erased
 *     by a stale alive gossip;
 * which matches: same-seq suspicion-over-alive, leave-over-dead.
 */
function stateRank(state: MemberState): number {
  switch (state) {
    case 'alive':
      return 0;
    case 'suspected':
      return 1;
    case 'dead':
      return 2;
    case 'left':
      return 3;
  }
}

export function sameIdentity(a: NodeIdentity, b: NodeIdentity): boolean {
  return a.id === b.id && a.incarnation === b.incarnation && a.seq === b.seq;
}

/**
 * Compare two records of the SAME member id.
 * Returns >0 when `a` is strictly newer/stronger, 0 when equivalent,
 * <0 when `b` is stronger.
 *
 * Ordering rules:
 *  1. A strictly greater incarnation overrides everything (restart).
 *  2. Within the same incarnation, terminal states (dead/left) close the
 *     identity and cannot be overridden inside that incarnation; leave wins
 *     over dead if both terminal records are seen.
 *  3. Otherwise compare alive-declaration seq (refutation via higher seq).
 *  4. Same seq: suspected > alive; dead > suspected; left > dead.
 */
export function compareEntries(a: MemberUpdate, b: MemberUpdate): number {
  if (a.id !== b.id) {
    throw new Error(`compareEntries called with different ids: ${a.id} vs ${b.id}`);
  }
  if (a.incarnation !== b.incarnation) {
    return a.incarnation > b.incarnation ? 1 : -1;
  }
  const aTerminal = TERMINAL_STATES.has(a.state);
  const bTerminal = TERMINAL_STATES.has(b.state);
  if (aTerminal && bTerminal) {
    return stateRank(a.state) - stateRank(b.state);
  }
  if (aTerminal || bTerminal) {
    // The terminal record always wins within the same incarnation.
    return aTerminal ? 1 : -1;
  }
  if (a.seq !== b.seq) {
    return a.seq > b.seq ? 1 : -1;
  }
  return stateRank(a.state) - stateRank(b.state);
}

/** True when `incoming` would change the local view for its member. */
export function isNewer(incoming: MemberUpdate, local: MemberUpdate | undefined): boolean {
  if (!local) return true;
  return compareEntries(incoming, local) > 0;
}

/** True when `incoming` explicitly carries a faultDomain key (even if nullish). */
export function declaresFaultDomain(update: MemberUpdate): boolean {
  return Object.prototype.hasOwnProperty.call(update, 'faultDomain');
}

/**
 * Return `base` with its fault domain replaced. An `undefined` domain removes
 * the key entirely so records without a declared domain never carry a
 * `faultDomain: undefined` entry (keeps snapshots tidy and deepEqual-stable).
 */
export function withFaultDomain(base: MemberUpdate, domain: string | undefined): MemberUpdate {
  if (domain === undefined) {
    const copy: MemberUpdate = { ...base };
    delete copy.faultDomain;
    return copy;
  }
  return { ...base, faultDomain: domain };
}

/**
 * Fault domains never participate in identity ordering: a record of the same
 * identity may carry a different domain and simply refresh that metadata.
 * Absence of the key means "no information", which must not erase a known
 * domain; an explicitly present `faultDomain: undefined` means "cleared".
 */
export function faultDomainDiffers(
  incoming: MemberUpdate,
  local: MemberUpdate | undefined,
): boolean {
  if (!local) return false;
  return declaresFaultDomain(incoming) && incoming.faultDomain !== local.faultDomain;
}

function classifyAccept(incoming: MemberUpdate, previous: MemberUpdate | undefined): MergeDecision['reason'] {
  if (!previous) return 'new-entry';
  if (incoming.incarnation > previous.incarnation) return 'incarnation-override';
  if (incoming.incarnation < previous.incarnation) return 'rejected-incarnation';
  if (incoming.seq > previous.seq) return 'replaced-older';
  if (incoming.seq < previous.seq) return 'rejected-stale';
  // Same incarnation, same seq.
  if (incoming.state === 'suspected' && previous.state === 'alive') {
    return 'suspect-over-alive-same-seq';
  }
  return 'replaced-older';
}

/**
 * Merge one incoming update into a local view map.
 *
 * The map is mutated in place. The returned decision explains the outcome so
 * callers can audit every suspicion / refutation / death decision.
 *
 * Key guarantee: re-receiving the SAME suspicion is a duplicate no-op and
 * never refreshes `suspectDeadline`, so repeated gossip cannot extend the
 * suspicion window.
 */
export function mergeUpdate(
  view: Map<string, MemberUpdate>,
  incoming: MemberUpdate,
): MergeDecision {
  const previous = view.get(incoming.id);
  if (!previous) {
    view.set(incoming.id, { ...incoming });
    return { accepted: true, reason: 'new-entry' };
  }

  const cmp = compareEntries(incoming, previous);
  if (cmp < 0) {
    // Old incarnation, old seq, or weaker same-incarnation state: discard.
    // Late acks / stale gossip can never resurrect a closed or newer identity.
    return {
      accepted: false,
      reason:
        incoming.incarnation < previous.incarnation ? 'rejected-incarnation' : 'rejected-stale',
      previous,
    };
  }
  if (cmp === 0) {
    // Identity is unchanged. A strictly newer fault-domain declaration still
    // refreshes the stored metadata without touching identity ordering.
    if (faultDomainDiffers(incoming, previous)) {
      view.set(incoming.id, withFaultDomain(previous, incoming.faultDomain));
      return { accepted: true, reason: 'fault-domain-updated', previous };
    }
    if (
      incoming.state === 'suspected' &&
      previous.state === 'suspected' &&
      incoming.seq === previous.seq &&
      incoming.incarnation === previous.incarnation
    ) {
      // Duplicate suspicion: keep the ORIGINAL deadline. No extension.
      return { accepted: false, reason: 'duplicate-noop', previous };
    }
    // Equivalent strength otherwise (e.g. identical records): nothing to do.
    return { accepted: false, reason: 'duplicate-noop', previous };
  }

  const reason = classifyAccept(incoming, previous);
  // A terminal record can only be replaced inside the same incarnation by a
  // stronger terminal record (left > dead). A strictly greater incarnation
  // always overrides (restart with a new identity). compareEntries already
  // enforces this ordering; everything else reaching here with a terminal
  // predecessor is rejected.
  if (TERMINAL_STATES.has(previous.state) && incoming.incarnation === previous.incarnation) {
    if (!TERMINAL_STATES.has(incoming.state)) {
      return { accepted: false, reason: 'rejected-terminal', previous };
    }
  }

  // A strictly newer identity that does not declare a fault domain must not
  // erase a domain we already know for this stable id.
  const carriedDomain = declaresFaultDomain(incoming) ? incoming.faultDomain : previous.faultDomain;
  view.set(incoming.id, withFaultDomain(incoming, carriedDomain));
  return { accepted: true, reason, previous };
}

/** Is the given identity exactly the member's current known identity? */
export function identityMatches(update: MemberUpdate | undefined, id: NodeIdentity): boolean {
  return !!update && sameIdentity(update, id);
}

/**
 * Pick up to `n` helpers for an indirect probe, preferring fault-domain
 * diversity so a rack-level outage cannot take out the direct target and all
 * of its relay helpers at once.
 *
 * Rules, in order:
 *  1. Never pick the target itself.
 *  2. Pass 1 takes at most ONE helper per distinct KNOWN non-target domain, in
 *     the order the candidates were supplied. Callers pass candidates in a
 *     deterministic order, so identical inputs reproduce identical picks.
 *  3. If slots remain, pass 2 tops up from the still-unpicked candidates in
 *     order, preferring other domains, then peers whose domain is unknown,
 *     and only lastly peers that share the target's domain. This keeps a
 *     same-rack helper as the last resort behind any peer of unknown domain.
 *  4. Never exceed `n` helpers, and never repeat a helper.
 *
 * A candidate with no declared domain is never treated as a distinct domain:
 * unknown affiliation is no evidence of diversity, so such peers only ever fill
 * leftover slots rather than displacing a genuinely different known domain.
 */
export function selectHelpersByFaultDomain(
  candidates: readonly string[],
  targetId: string,
  n: number,
  domainOf?: (id: string) => string | undefined,
): string[] {
  if (n <= 0) return [];
  const domain = domainOf ?? (() => undefined);
  const targetDomain = domain(targetId);
  const ordered = candidates.filter((id) => id !== targetId);

  const picked: string[] = [];
  const used = new Set<string>();

  // Pass 1: one helper per distinct KNOWN non-target domain, in candidate order.
  const domainsTaken = new Set<string>();
  for (const id of ordered) {
    if (picked.length >= n) break;
    const d = domain(id);
    // Unknown or target-affiliated candidates never seed pass 1; they are
    // handled by the ordered top-up in pass 2.
    if (d === undefined) continue;
    if (targetDomain !== undefined && d === targetDomain) continue;
    if (domainsTaken.has(d)) continue;
    domainsTaken.add(d);
    picked.push(id);
    used.add(id);
  }

  // Pass 2: fill remaining slots in candidate order, preferring other known
  // domains, then unknown-domain peers, and same-target-domain peers last.
  if (picked.length < n) {
    const unknown: string[] = [];
    const sameDomain: string[] = [];
    for (const id of ordered) {
      if (picked.length >= n) break;
      if (used.has(id)) continue;
      const d = domain(id);
      if (d === undefined) {
        unknown.push(id);
        continue;
      }
      if (targetDomain !== undefined && d === targetDomain) {
        sameDomain.push(id);
        continue;
      }
      picked.push(id);
      used.add(id);
    }
    for (const id of unknown) {
      if (picked.length >= n) break;
      picked.push(id);
      used.add(id);
    }
    for (const id of sameDomain) {
      if (picked.length >= n) break;
      picked.push(id);
      used.add(id);
    }
  }

  return picked.slice(0, n);
}
