/**
 * Quorum qualification and witness construction.
 *
 * A set qualifies for an operation when it reaches that operation's minimum
 * total weight and touches the minimum number of distinct fault domains.
 * Zero-weight replicas still carry their domain, so they can satisfy
 * `minDomains`; that follows the policy definition literally.
 *
 * The empty set qualifies iff both thresholds are zero.
 */

import type {
  Capability,
  DomainName,
  QuorumKind,
  QuorumPolicy,
  QuorumWitness,
  ReplicaId,
  Slack,
} from "./types.ts";
import { compareStrings } from "./model.ts";
import type { NormalizedWorld } from "./model.ts";

export interface SetMeasure {
  readonly weight: number;
  readonly domains: DomainName[];
  readonly domainCount: number;
}

export function policyOf(world: NormalizedWorld, kind: QuorumKind): QuorumPolicy {
  return kind === "read" ? world.readPolicy : world.writePolicy;
}

function weightMapOf(world: NormalizedWorld, kind: QuorumKind): ReadonlyMap<ReplicaId, number> {
  return kind === "read" ? world.readWeight : world.writeWeight;
}

export function weightOf(world: NormalizedWorld, kind: QuorumKind, replica: ReplicaId): number {
  const weight = weightMapOf(world, kind).get(replica);
  if (weight === undefined) throw new Error(`Unknown replica ${JSON.stringify(replica)}`);
  return weight;
}

export function domainOf(world: NormalizedWorld, replica: ReplicaId): DomainName {
  const domain = world.domainOf.get(replica);
  if (domain === undefined) throw new Error(`Replica ${JSON.stringify(replica)} has no fault domain`);
  return domain;
}

export function measureSet(
  world: NormalizedWorld,
  kind: QuorumKind,
  replicas: readonly ReplicaId[],
): SetMeasure {
  let weight = 0;
  const domainSet = new Set<DomainName>();
  for (const replica of replicas) {
    weight += weightOf(world, kind, replica);
    domainSet.add(domainOf(world, replica));
  }
  return { weight, domains: [...domainSet], domainCount: domainSet.size };
}

export function qualifies(weight: number, domainCount: number, policy: QuorumPolicy): boolean {
  return weight >= policy.minWeight && domainCount >= policy.minDomains;
}

/** Measures a concrete replica set against one operation's policy. */
export function capability(
  world: NormalizedWorld,
  kind: QuorumKind,
  replicas: readonly ReplicaId[],
): Capability {
  const policy = policyOf(world, kind);
  const measure = measureSet(world, kind, replicas);
  return Object.freeze({
    kind,
    replicas: Object.freeze([...replicas].sort(compareStrings)),
    totalWeight: measure.weight,
    domains: Object.freeze([...measure.domains].sort(compareStrings)),
    minWeight: policy.minWeight,
    minDomains: policy.minDomains,
    qualified: qualifies(measure.weight, measure.domainCount, policy),
    shortfall: Object.freeze({
      weight: Math.max(0, policy.minWeight - measure.weight),
      domains: Math.max(0, policy.minDomains - measure.domainCount),
    }),
  });
}

export function slackOf(cap: Capability): Slack {
  return Object.freeze({
    weight: cap.totalWeight - cap.minWeight,
    domains: cap.domains.length - cap.minDomains,
  });
}

/**
 * Extends `base` with replicas from `pool` until it qualifies under `policy`.
 *
 * Precondition: `base ∪ pool` qualifies (callers guarantee it by construction).
 * The result is a superset of `base`, a subset of `base ∪ pool`, and directly
 * recomputable. Candidates enter highest-weight-first, then the remainder,
 * which is only needed when a missing fault domain forces it.
 */
export function completeQuorum(
  world: NormalizedWorld,
  kind: QuorumKind,
  base: readonly ReplicaId[],
  pool: readonly ReplicaId[],
  policy: QuorumPolicy,
): QuorumWitness {
  const chosen: ReplicaId[] = [];
  const seen = new Set<ReplicaId>();
  for (const replica of base) {
    weightOf(world, kind, replica);
    domainOf(world, replica);
    if (!seen.has(replica)) {
      seen.add(replica);
      chosen.push(replica);
    }
  }
  const candidates = pool.filter((replica) => {
    weightOf(world, kind, replica);
    domainOf(world, replica);
    return !seen.has(replica);
  });
  candidates.sort((a, b) => {
    const diff = weightOf(world, kind, b) - weightOf(world, kind, a);
    return diff !== 0 ? diff : compareStrings(a, b);
  });

  const domainSet = new Set<DomainName>();
  let weight = 0;
  for (const replica of chosen) {
    weight += weightOf(world, kind, replica);
    domainSet.add(domainOf(world, replica));
  }

  if (!qualifies(weight, domainSet.size, policy)) {
    for (const replica of candidates) {
      chosen.push(replica);
      weight += weightOf(world, kind, replica);
      domainSet.add(domainOf(world, replica));
      if (qualifies(weight, domainSet.size, policy)) break;
    }
  }

  if (!qualifies(weight, domainSet.size, policy)) {
    throw new Error(
      `Internal error: base union pool does not qualify for ${kind} ` +
        `(need ${policy.minWeight} weight / ${policy.minDomains} domains)`,
    );
  }

  return Object.freeze({
    replicas: Object.freeze([...chosen].sort(compareStrings)),
    totalWeight: weight,
    domains: Object.freeze([...domainSet].sort(compareStrings)),
    minWeight: policy.minWeight,
    minDomains: policy.minDomains,
  });
}

/** Set intersection, deterministically ordered. */
export function intersect(a: readonly string[], b: readonly string[]): string[] {
  const inB = new Set(b);
  return [...new Set(a)].filter((id) => inB.has(id)).sort(compareStrings);
}

/** Builds a validated qualifying witness. Throws if the set does not qualify. */
export function quorumWitness(
  world: NormalizedWorld,
  kind: QuorumKind,
  replicas: readonly ReplicaId[],
): QuorumWitness {
  const policy = policyOf(world, kind);
  const measure = measureSet(world, kind, replicas);
  if (!qualifies(measure.weight, measure.domainCount, policy)) {
    throw new Error(
      `Internal error: set does not qualify as a ${kind} quorum ` +
        `(${measure.weight}/${measure.domainCount} vs ${policy.minWeight}/${policy.minDomains})`,
    );
  }
  return Object.freeze({
    replicas: Object.freeze([...replicas].sort(compareStrings)),
    totalWeight: measure.weight,
    domains: Object.freeze([...measure.domains].sort(compareStrings)),
    minWeight: policy.minWeight,
    minDomains: policy.minDomains,
  });
}
