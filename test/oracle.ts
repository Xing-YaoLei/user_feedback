/**
 * Independent brute-force oracle for the tests.
 *
 * Deliberately written from the formal definition, without sharing any search
 * reduction with the implementation:
 *   - enumerate every legal (D, O) pair (all domain subsets and all extra
 *     replica subsets that respect the quotas and the disjointness rule);
 *   - intersection: enumerate every replica subset for R and every replica
 *     subset for W, filter qualifying ones, and look for a disjoint-after-failure
 *     pair. Exponential, so tests only use it on small worlds;
 *   - availability: for each failure, test the survivor set directly.
 *
 * The oracle also enumerates *non-maximal* legal failures, so it genuinely
 * cross-checks the maximal-failure reduction.
 */

import type { FailureSet, QuorumPolicy, WorldSpec, StrategySwitchSpec, MixDirection } from "../src/types.ts";

export interface OracleResult {
  intersectionHolds: boolean;
  availabilityRead: boolean;
  availabilityWrite: boolean;
  availabilityHolds: boolean;
  legalFailureSetCount: number;
  /** First intersection violation found, for comparison against the verifier. */
  firstIntersectionViolation: {
    failedReplicas: string[];
    readQuorum: string[];
    writeQuorum: string[];
  } | null;
  /** First availability violation found. */
  firstAvailabilityViolation: {
    failure: FailureSet;
    failedReplicas: string[];
    survivors: string[];
    missing: "read" | "write" | "both";
  } | null;
}

function subsets<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  const n = items.length;
  for (let mask = 0; mask < 1 << n; mask += 1) {
    const set: T[] = [];
    for (let i = 0; i < n; i += 1) if (mask & (1 << i)) set.push(items[i]);
    out.push(set);
  }
  return out;
}

function qualifies(
  set: readonly string[],
  weights: Readonly<Record<string, number>>,
  domains: Readonly<Record<string, string>>,
  policy: QuorumPolicy,
): boolean {
  let weight = 0;
  const distinct = new Set<string>();
  for (const replica of set) {
    weight += weights[replica];
    distinct.add(domains[replica]);
  }
  return weight >= policy.minWeight && distinct.size >= policy.minDomains;
}

function domainMembers(spec: WorldSpec): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const replica of spec.replicas) {
    const domain = spec.faultDomains[replica];
    let members = map.get(domain);
    if (members === undefined) {
      members = [];
      map.set(domain, members);
    }
    members.push(replica);
  }
  return map;
}

/** Every legal effective failure set, as { failure, failed }. */
function legalFailures(spec: WorldSpec): Array<{ failure: FailureSet; failed: string[]; survivors: string[] }> {
  const members = domainMembers(spec);
  const domains = [...members.keys()];
  const result: Array<{ failure: FailureSet; failed: string[]; survivors: string[] }> = [];

  for (const failedDomains of subsets(domains)) {
    if (failedDomains.length > spec.faultBudget.maxDomains) continue;
    const alreadyFailed = new Set<string>();
    for (const domain of failedDomains) for (const replica of members.get(domain)!) alreadyFailed.add(replica);
    const remaining = spec.replicas.filter((replica) => !alreadyFailed.has(replica));
    for (const extras of subsets(remaining)) {
      if (extras.length > spec.faultBudget.maxOtherReplicas) continue;
      const failedSet = new Set<string>(alreadyFailed);
      for (const replica of extras) failedSet.add(replica);
      const failed = spec.replicas.filter((replica) => failedSet.has(replica));
      const survivors = spec.replicas.filter((replica) => !failedSet.has(replica));
      result.push({
        failure: { failedDomains: [...failedDomains].sort(), otherFailedReplicas: [...extras].sort() },
        failed,
        survivors,
      });
    }
  }
  return result;
}

export function oracle(spec: WorldSpec): OracleResult {
  const failures = legalFailures(spec);
  const replicaSubsets = subsets(spec.replicas);
  const readQuorums = replicaSubsets.filter((set) =>
    qualifies(set, spec.readWeights, spec.faultDomains, spec.readPolicy),
  );
  const writeQuorums = replicaSubsets.filter((set) =>
    qualifies(set, spec.writeWeights, spec.faultDomains, spec.writePolicy),
  );

  let intersectionHolds = true;
  let firstIntersectionViolation: OracleResult["firstIntersectionViolation"] = null;
  let availabilityHolds = true;
  let firstAvailabilityViolation: OracleResult["firstAvailabilityViolation"] = null;

  for (const { failure, failed, survivors } of failures) {
    const failedSet = new Set(failed);
    if (intersectionHolds && firstIntersectionViolation === null) {
      for (const read of readQuorums) {
        for (const write of writeQuorums) {
          // The property is: at least one common replica survives the failure.
          // Disjoint read/write quorums violate it too (zero common replicas).
          let commonSurviving = 0;
          for (const replica of read) {
            if (write.includes(replica) && !failedSet.has(replica)) commonSurviving += 1;
          }
          if (commonSurviving === 0) {
            intersectionHolds = false;
            firstIntersectionViolation = {
              failedReplicas: failed,
              readQuorum: read,
              writeQuorum: write,
            };
            break;
          }
        }
        if (!intersectionHolds) break;
      }
    }

    if (availabilityHolds && firstAvailabilityViolation === null) {
      const readOk = qualifies(survivors, spec.readWeights, spec.faultDomains, spec.readPolicy);
      const writeOk = qualifies(survivors, spec.writeWeights, spec.faultDomains, spec.writePolicy);
      if (!readOk || !writeOk) {
        availabilityHolds = false;
        firstAvailabilityViolation = {
          failure,
          failedReplicas: failed,
          survivors,
          missing: !readOk && !writeOk ? "both" : !readOk ? "read" : "write",
        };
      }
    }
  }

  // availabilityRead / availabilityWrite: whether ANY legal failure loses them.
  let availabilityRead = true;
  let availabilityWrite = true;
  for (const { survivors } of failures) {
    if (!qualifies(survivors, spec.readWeights, spec.faultDomains, spec.readPolicy)) availabilityRead = false;
    if (!qualifies(survivors, spec.writeWeights, spec.faultDomains, spec.writePolicy)) availabilityWrite = false;
  }

  return {
    intersectionHolds,
    availabilityRead,
    availabilityWrite,
    availabilityHolds,
    legalFailureSetCount: failures.length,
    firstIntersectionViolation,
    firstAvailabilityViolation,
  };
}

export { qualifies, legalFailures, subsets };

/**
 * Independent brute-force oracle for a strategy switch.
 *
 * For each of the four configurations (old on its own, new on its own, and the
 * two mixing directions) it rebuilds a plain world spec and runs the existing
 * oracle over every legal failure — including non-maximal ones — and every
 * replica subset, sharing none of the implementation's search reductions.
 */
export interface SwitchOracleResult {
  /** Keyed per configuration: "old", "new", and both mixing directions. */
  readonly verdicts: Readonly<
    Record<"old" | "new" | MixDirection, {
      readonly intersectionHolds: boolean;
      readonly availabilityHolds: boolean;
    }>
  >;
}

function strategyWorld(spec: StrategySwitchSpec, strategy: {
  readWeights: Readonly<Record<string, number>>;
  writeWeights: Readonly<Record<string, number>>;
  readPolicy: QuorumPolicy;
  writePolicy: QuorumPolicy;
}): WorldSpec {
  return {
    replicas: [...spec.replicas],
    faultDomains: { ...spec.faultDomains },
    readWeights: { ...strategy.readWeights },
    writeWeights: { ...strategy.writeWeights },
    readPolicy: strategy.readPolicy,
    writePolicy: strategy.writePolicy,
    faultBudget: { ...spec.faultBudget },
  };
}

export function switchOracle(spec: StrategySwitchSpec): SwitchOracleResult {
  const oldResult = oracle(strategyWorld(spec, spec.oldStrategy));
  const newResult = oracle(strategyWorld(spec, spec.newStrategy));
  const oldReadNewWrite = oracle(
    strategyWorld(spec, {
      readWeights: spec.oldStrategy.readWeights,
      writeWeights: spec.newStrategy.writeWeights,
      readPolicy: spec.oldStrategy.readPolicy,
      writePolicy: spec.newStrategy.writePolicy,
    }),
  );
  const newReadOldWrite = oracle(
    strategyWorld(spec, {
      readWeights: spec.newStrategy.readWeights,
      writeWeights: spec.oldStrategy.writeWeights,
      readPolicy: spec.newStrategy.readPolicy,
      writePolicy: spec.oldStrategy.writePolicy,
    }),
  );

  return {
    verdicts: {
      old: {
        intersectionHolds: oldResult.intersectionHolds,
        availabilityHolds: oldResult.availabilityHolds,
      },
      new: {
        intersectionHolds: newResult.intersectionHolds,
        availabilityHolds: newResult.availabilityHolds,
      },
      "old-read/new-write": {
        intersectionHolds: oldReadNewWrite.intersectionHolds,
        availabilityHolds: oldReadNewWrite.availabilityHolds,
      },
      "new-read/old-write": {
        intersectionHolds: newReadOldWrite.intersectionHolds,
        availabilityHolds: newReadOldWrite.availabilityHolds,
      },
    },
  };
}
