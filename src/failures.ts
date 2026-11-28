/**
 * Legal failure sets: representation, validation, exhaustive maximal
 * enumeration, and witness minimization.
 *
 * A failure is `(D, O)`: whole domains in `D` plus individual replicas in `O`,
 * with `O` disjoint from every replica of every domain in `D`. The effective
 * failed replica set is the union of both parts.
 *
 * Enumeration covers every legal failure set with a small, provably complete
 * reduction: only *maximal* failures are produced.
 *
 *   Maximal failure = `|D| = min(maxDomains, domainCount)` and
 *                     `|O| = min(maxOtherReplicas, |replicas outside D|)`.
 *
 * Completeness argument (used by both property checks):
 * for any legal failure `E`, choose `D' ⊇ D_E` with `|D'| = k`, then extend
 * `O_E \ members(D')` to the required quota; every replica of `E` lands either
 * in a failed domain of `D'` or in the extra set, so `E ⊆ Failed(maximal)`.
 * Qualification is upward closed in the replica set and both properties are
 * monotone in the failed set, so a counterexample at a smaller failure always
 * yields one at a maximal failure, and a proof at all maximal failures covers
 * every legal failure.
 */

import type { DomainName, FailureSet, ReplicaId } from "./types.ts";
import type { NormalizedWorld } from "./model.ts";
import { compareStrings } from "./model.ts";
import { combinations } from "./combinatorics.ts";

export interface MaximalFailure {
  readonly failure: FailureSet;
  readonly failedReplicas: ReplicaId[];
  readonly survivors: ReplicaId[];
}

function freezeFailure(failedDomains: readonly DomainName[], other: readonly ReplicaId[]): FailureSet {
  return Object.freeze({
    failedDomains: Object.freeze([...failedDomains].sort(compareStrings)),
    otherFailedReplicas: Object.freeze([...other].sort(compareStrings)),
  });
}

/** Union of failed-domain members and individually failed replicas. */
export function failedReplicasOf(world: NormalizedWorld, failure: FailureSet): ReplicaId[] {
  const failed = new Set<ReplicaId>();
  for (const domain of failure.failedDomains) {
    const members = world.replicasOfDomain.get(domain);
    if (members === undefined) {
      throw new Error(`Failure set names unknown fault domain ${JSON.stringify(domain)}`);
    }
    for (const replica of members) failed.add(replica);
  }
  for (const replica of failure.otherFailedReplicas) {
    if (!world.domainOf.has(replica)) {
      throw new Error(`Failure set names unknown replica ${JSON.stringify(replica)}`);
    }
    failed.add(replica);
  }
  return [...failed].sort(compareStrings);
}

/** Every replica not failed by `failure`. */
export function survivorsOf(world: NormalizedWorld, failure: FailureSet): ReplicaId[] {
  const failed = new Set(failedReplicasOf(world, failure));
  return world.replicas.filter((replica) => !failed.has(replica));
}

/**
 * Human-readable reason the failure set is not legal, or `null` when it is.
 * Checks quotas, membership, and the disjointness rule between `D` and `O`.
 */
export function illegalReason(world: NormalizedWorld, failure: FailureSet): string | null {
  const domains = new Set<string>();
  for (const domain of failure.failedDomains) {
    if (!world.replicasOfDomain.has(domain)) {
      return `unknown fault domain ${JSON.stringify(domain)}`;
    }
    if (domains.has(domain)) return `fault domain ${JSON.stringify(domain)} listed twice`;
    domains.add(domain);
  }
  if (failure.failedDomains.length > world.maxDomains) {
    return `${failure.failedDomains.length} failed domains exceed the quota of ${world.maxDomains}`;
  }
  const others = new Set<string>();
  for (const replica of failure.otherFailedReplicas) {
    if (!world.domainOf.has(replica)) {
      return `unknown replica ${JSON.stringify(replica)} in otherFailedReplicas`;
    }
    if (others.has(replica)) return `replica ${JSON.stringify(replica)} listed twice in otherFailedReplicas`;
    if (domains.has(world.domainOf.get(replica)!)) {
      return `replica ${JSON.stringify(replica)} lies in whole-failed domain ${JSON.stringify(world.domainOf.get(replica))}`;
    }
    others.add(replica);
  }
  if (failure.otherFailedReplicas.length > world.maxOtherReplicas) {
    return `${failure.otherFailedReplicas.length} individual failures exceed the quota of ${world.maxOtherReplicas}`;
  }
  return null;
}

export function isLegalFailureSet(world: NormalizedWorld, failure: FailureSet): boolean {
  return illegalReason(world, failure) === null;
}

/**
 * Yields every maximal failure (and its survivors). Each `(D, O)` pair has the
 * quotas filled to capacity, so every legal failure set is a subset of one of
 * these effective failed sets. The generator is lazy, so a consumer with a
 * failure-set budget stops the enumeration early.
 */
export function* maximalFailures(world: NormalizedWorld): Generator<MaximalFailure> {
  const domainQuota = Math.min(world.maxDomains, world.domains.length);
  const extraQuota = world.maxOtherReplicas;
  for (const failedDomains of combinations(world.domains, domainQuota)) {
    const failedByDomains = new Set<ReplicaId>();
    for (const domain of failedDomains) {
      for (const replica of world.replicasOfDomain.get(domain)!) failedByDomains.add(replica);
    }
    const remaining = world.replicas.filter((replica) => !failedByDomains.has(replica));
    const extraCount = Math.min(extraQuota, remaining.length);
    for (const otherFailedReplicas of combinations(remaining, extraCount)) {
      const failure = freezeFailure(failedDomains, otherFailedReplicas);
      const failedReplicas = failedReplicasOf(world, failure);
      const survivors = world.replicas.filter((replica) => !failedByDomains.has(replica) && !otherFailedReplicas.includes(replica));
      yield { failure, failedReplicas, survivors };
    }
  }
}

/**
 * Greedily shrinks `failure` while `isStillBad` remains true, trying whole
 * domains then extras. Removing a domain or an extra keeps legality: `D`
 * shrinks and `O` only loses members and contains no replica of any remaining
 * failed domain. The result is an inclusion-minimal bad failure.
 */
export function minimizeFailure(
  world: NormalizedWorld,
  failure: FailureSet,
  isStillBad: (candidate: FailureSet) => boolean,
): FailureSet {
  let domains = [...failure.failedDomains].sort(compareStrings);
  let extras = [...failure.otherFailedReplicas].sort(compareStrings);
  let shrunk = true;
  while (shrunk) {
    shrunk = false;
    for (const domain of [...domains]) {
      const candidate = freezeFailure(domains.filter((d) => d !== domain), extras);
      if (isStillBad(candidate)) {
        domains = [...candidate.failedDomains];
        shrunk = true;
        break;
      }
    }
    if (shrunk) continue;
    for (const extra of [...extras]) {
      const candidate = freezeFailure(domains, extras.filter((r) => r !== extra));
      if (isStillBad(candidate)) {
        extras = [...candidate.otherFailedReplicas];
        shrunk = true;
        break;
      }
    }
  }
  return freezeFailure(domains, extras);
}

/** Convenience for tests and reports: recompute the whole witness bundle. */
export function describeFailure(
  world: NormalizedWorld,
  failure: FailureSet,
): MaximalFailure {
  const failedReplicas = failedReplicasOf(world, failure);
  return { failure, failedReplicas, survivors: survivorsOf(world, failure) };
}
