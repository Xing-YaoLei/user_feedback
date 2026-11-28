/**
 * Property 1 — intersection safety.
 *
 * For a fixed effective failure F with survivor set S, a violation exists iff
 * some qualifying read set R and qualifying write set W have (R ∩ W) ⊆ Failed(F).
 *
 * Reduction used by the search, proved both ways:
 *   (⇒) Given T ⊆ S, let R = F ∪ T and W = F ∪ (S \ T). Since S is disjoint
 *       from F, R ∩ W = F exactly, so the pair violates F as soon as R
 *       read-qualifies and W write-qualifies.
 *   (⇐) Given a violating pair (R, W), let T = R ∩ S. Then R ⊆ F ∪ T, so F ∪ T
 *       read-qualifies by upward closure. A replica in W ∩ S ∩ T would lie in
 *       R ∩ W ⊆ F, impossible on the survivor side, so W ∩ S ⊆ S \ T and
 *       W ⊆ F ∪ (S \ T) write-qualifies. The canonical pair intersects in F.
 *   So examining canonical pairs (F ∪ T, F ∪ (S \ T)) is exact.
 *
 * Search: DFS over every subset T ⊆ S, evaluating any T whose read side
 * qualifies. Supersets of a read-qualifying T only shrink the write-side
 * complement, so a non-violating qualifying T prunes its supersets soundly.
 * Two monotone upper bounds prune the rest: a suffix-weight bound on the read
 * threshold, and the current write-complement's weight/domain count (which can
 * only shrink as T grows) against the write policy. Nothing is sampled.
 *
 * Maximality: intersection violations are monotone in the failed set because R
 * and W do not depend on F. A violation at a legal F' ⊆ F is a violation at F,
 * so checking maximal failures covers every legal failure.
 */

import type {
  FailureSet,
  IntersectionDetail,
  PropertyResult,
  QuorumWitness,
  SearchBudget,
} from "./types.ts";
import { compareStrings } from "./model.ts";
import type { NormalizedWorld } from "./model.ts";
import { domainOf, intersect, measureSet, policyOf, quorumWitness, weightOf } from "./quorum.ts";
import { describeFailure, maximalFailures, minimizeFailure } from "./failures.ts";
import type { MaximalFailure } from "./failures.ts";

const JUSTIFICATION =
  "Only maximal legal failures (whole-domain quota and extra-replica quota both filled) are examined. " +
  "Every legal failure F' satisfies Failed(F') ⊆ Failed(F) for some maximal failure F. " +
  "Qualification is upward closed and the intersection-violation predicate is monotone in the failed set " +
  "(the read and write sets themselves do not depend on the failure), so a violation at F' is also a " +
  "violation at F. Checking every maximal failure therefore decides the property for every legal failure.";

/** Node cap for each best-effort witness-shrinking probe. */
const SHRINK_PROBE_NODES = 2_000;

interface SearchState {
  candidateChecks: number;
  readonly maxCandidateChecks: number;
  exhausted: boolean;
}

interface ViolationPair {
  readonly read: QuorumWitness;
  readonly write: QuorumWitness;
}

/** Checks intersection safety exhaustively. */
export function checkIntersection(
  world: NormalizedWorld,
  budget: SearchBudget,
): PropertyResult<IntersectionDetail> {
  const state: SearchState = {
    candidateChecks: 0,
    maxCandidateChecks: budget.maxCandidateChecks,
    exhausted: false,
  };
  let examined = 0;

  for (const maximal of maximalFailures(world)) {
    if (budget.maxFailureSets > 0 && examined >= budget.maxFailureSets) {
      return undetermined("failure-sets", examined, state);
    }
    examined += 1;

    const violation = searchFailure(world, maximal, state);
    if (state.exhausted) return undetermined("candidate-checks", examined, state);
    if (violation !== null) return buildViolation(world, maximal, examined, state, violation);
  }

  return {
    property: "intersection",
    status: "holds",
    detail: {
      kind: "holds",
      coverage: {
        strategy: "maximal-failure-sets",
        justification: JUSTIFICATION,
        examined,
        total: examined,
        complete: true,
      },
      candidateChecks: state.candidateChecks,
    },
  };
}

function undetermined(
  exhausted: "failure-sets" | "candidate-checks",
  examined: number,
  state: SearchState,
): PropertyResult<IntersectionDetail> {
  return {
    property: "intersection",
    status: "undetermined",
    detail: {
      kind: "undetermined",
      reason: "budget-exhausted",
      exhausted,
      coverage: {
        strategy: "maximal-failure-sets",
        justification: JUSTIFICATION,
        examined,
        total: null,
        complete: false,
      },
      candidateChecks: state.candidateChecks,
    },
  };
}

/**
 * Turns a found violation into a tight report: try to shrink the failure while
 * it still admits a violation, then recompute the canonical witness for the
 * shrunk failure. The shrink probes run under a small private budget; if they
 * run out the original witness is kept. A witness is never discarded or
 * replaced by a weaker one, so the reported counterexample is always valid.
 */
function buildViolation(
  world: NormalizedWorld,
  found: MaximalFailure,
  examined: number,
  state: SearchState,
  initial: ViolationPair,
): PropertyResult<IntersectionDetail> {
  // Shrink probes are a best-effort polish step, so they get a bounded slice
  // rather than the (possibly enormous) main budget.
  const admitsViolation = (candidate: FailureSet): boolean =>
    searchFailure(world, describeFailure(world, candidate), {
      candidateChecks: 0,
      maxCandidateChecks: SHRINK_PROBE_NODES,
      exhausted: false,
    }) !== null;

  let pair = initial;
  let described = found;

  if (found.failure.failedDomains.length > 0 || found.failure.otherFailedReplicas.length > 0) {
    const shrunk = minimizeFailure(world, found.failure, admitsViolation);
    if (
      shrunk.failedDomains.length !== found.failure.failedDomains.length ||
      shrunk.otherFailedReplicas.length !== found.failure.otherFailedReplicas.length
    ) {
      const candidate = describeFailure(world, shrunk);
      const recomputed = searchFailure(world, candidate, {
        candidateChecks: 0,
        maxCandidateChecks: SHRINK_PROBE_NODES,
        exhausted: false,
      });
      if (recomputed !== null) {
        pair = recomputed;
        described = candidate;
      }
    }
  }

  const intersectionReplicas = intersect(pair.read.replicas, pair.write.replicas);
  const survivorsInIntersection = intersect(intersectionReplicas, described.survivors);
  if (survivorsInIntersection.length !== 0) {
    throw new Error(
      "Internal error: constructed intersection-safety witness has a surviving common replica",
    );
  }

  return {
    property: "intersection",
    status: "violated",
    detail: {
      kind: "violated",
      failureSet: described.failure,
      failedReplicas: described.failedReplicas,
      survivors: described.survivors,
      readQuorum: pair.read,
      writeQuorum: pair.write,
      intersectionReplicas,
      survivorsInIntersection,
      examinedFailureSets: examined,
      candidateChecks: state.candidateChecks,
    },
  };
}

/**
 * Exhaustive DFS over canonical pairs for one failure. Returns a violating
 * pair or null. Sets `state.exhausted` when the node budget is spent first.
 */
function searchFailure(
  world: NormalizedWorld,
  maximal: MaximalFailure,
  state: SearchState,
): ViolationPair | null {
  const readPolicy = policyOf(world, "read");
  const writePolicy = policyOf(world, "write");

  // Highest read weight first so the suffix bound prunes early.
  const survivors = [...maximal.survivors].sort((a, b) => {
    const diff = weightOf(world, "read", b) - weightOf(world, "read", a);
    return diff !== 0 ? diff : compareStrings(a, b);
  });
  const n = survivors.length;

  const baseRead = measureSet(world, "read", maximal.failedReplicas);
  const baseWrite = measureSet(world, "write", maximal.failedReplicas);
  const baseReadDomains = new Set(baseRead.domains);
  const baseWriteDomains = new Set(baseWrite.domains);

  const suffixWeight = new Array<number>(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i -= 1) {
    suffixWeight[i] = suffixWeight[i + 1] + weightOf(world, "read", survivors[i]);
  }

  const chosen = new Set<number>();
  let chosenReadWeight = 0;
  const chosenDomains = new Set<string>();

  // Write-side complement tracking. The eventual write set is S \ T, which only
  // shrinks as T grows, so its weight and domain count are monotonically
  // non-increasing along any DFS path. Their values at the current node are an
  // upper bound for every descendant, which makes an early prune sound.
  const survivorWriteTotal = measureSet(world, "write", survivors).weight;
  let chosenWriteWeight = 0;
  const complementPerDomain = new Map<string, number>();
  for (const replica of survivors) {
    const domain = domainOf(world, replica);
    complementPerDomain.set(domain, (complementPerDomain.get(domain) ?? 0) + 1);
  }

  const complementQualifiesUpperBound = (): boolean => {
    const complementWeight = survivorWriteTotal - chosenWriteWeight;
    if (baseWrite.weight + complementWeight < writePolicy.minWeight) return false;
    let domainCount = baseWriteDomains.size;
    for (const [domain, count] of complementPerDomain) {
      if (count > 0 && !baseWriteDomains.has(domain)) domainCount += 1;
    }
    return domainCount >= writePolicy.minDomains;
  };

  let found: ViolationPair | null = null;

  const readQualifiesNow = (): boolean => {
    if (baseRead.weight + chosenReadWeight < readPolicy.minWeight) return false;
    let domainCount = baseReadDomains.size;
    for (const domain of chosenDomains) {
      if (!baseReadDomains.has(domain)) domainCount += 1;
    }
    return domainCount >= readPolicy.minDomains;
  };

  const writeComplementQualifies = (): boolean => {
    let complementWeight = 0;
    const complementDomains = new Set<string>();
    for (let i = 0; i < n; i += 1) {
      if (chosen.has(i)) continue;
      const replica = survivors[i];
      complementWeight += weightOf(world, "write", replica);
      complementDomains.add(domainOf(world, replica));
    }
    if (baseWrite.weight + complementWeight < writePolicy.minWeight) return false;
    let domainCount = baseWriteDomains.size;
    for (const domain of complementDomains) {
      if (!baseWriteDomains.has(domain)) domainCount += 1;
    }
    return domainCount >= writePolicy.minDomains;
  };

  const record = (): void => {
    const readReplicas: string[] = [...maximal.failedReplicas];
    const writeReplicas: string[] = [...maximal.failedReplicas];
    for (let i = 0; i < n; i += 1) {
      if (chosen.has(i)) readReplicas.push(survivors[i]);
      else writeReplicas.push(survivors[i]);
    }
    found = {
      read: quorumWitness(world, "read", readReplicas),
      write: quorumWitness(world, "write", writeReplicas),
    };
  };

  const canStillReachReadWeight = (start: number): boolean =>
    baseRead.weight + chosenReadWeight + suffixWeight[start] >= readPolicy.minWeight;

  const expand = (start: number): boolean => {
    state.candidateChecks += 1;
    if (state.maxCandidateChecks > 0 && state.candidateChecks > state.maxCandidateChecks) {
      state.exhausted = true;
      return false;
    }
    if (!complementQualifiesUpperBound()) return false; // No descendant can restore the write side.
    if (readQualifiesNow()) {
      if (writeComplementQualifies()) {
        record();
        return true;
      }
      return false; // Supersets only shrink the write complement.
    }
    if (!canStillReachReadWeight(start)) return false;
    for (let i = start; i < n; i += 1) {
      const replica = survivors[i];
      chosen.add(i);
      chosenReadWeight += weightOf(world, "read", replica);
      chosenWriteWeight += weightOf(world, "write", replica);
      chosenDomains.add(domainOf(world, replica));
      const domain = domainOf(world, replica);
      complementPerDomain.set(domain, (complementPerDomain.get(domain) ?? 0) - 1);
      const hit = expand(i + 1);
      chosen.delete(i);
      chosenReadWeight -= weightOf(world, "read", replica);
      chosenWriteWeight -= weightOf(world, "write", replica);
      complementPerDomain.set(domain, (complementPerDomain.get(domain) ?? 0) + 1);
      chosenDomains.clear();
      for (const index of chosen) chosenDomains.add(domainOf(world, survivors[index]));
      if (hit) return true;
      if (state.exhausted) return false;
    }
    return false;
  };

  const hit = expand(0);
  return hit ? found : null;
}
