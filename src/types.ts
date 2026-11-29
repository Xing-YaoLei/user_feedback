/**
 * Public types for the read/write quorum-policy verifier.
 *
 * Formal model (also documented in README.md):
 *
 * 1. World
 *    - `replicas`: finite, non-empty set of replica ids.
 *    - `faultDomains`: maps every replica id to exactly one non-empty fault
 *      domain. Domains partition the replica set.
 *    - `readWeights` / `writeWeights`: non-negative integer weight per replica,
 *      independent per operation.
 *    - `readPolicy` / `writePolicy`: `minWeight` (minimum total weight) and
 *      `minDomains` (minimum number of distinct fault domains).
 *
 * 2. Qualifying set (quorum)
 *    A set R of replicas is a qualifying READ set iff
 *        sum(readWeights[r] for r in R) >= readPolicy.minWeight
 *      and |{faultDomains[r] : r in R}| >= readPolicy.minDomains.
 *    Qualifying WRITE sets are analogous. Qualification is upward closed:
 *    adding replicas never removes qualification.
 *
 * 3. Legal failure set
 *    A failure is a pair (D, O) with
 *      - D a set of whole fault domains, |D| <= faultBudget.maxDomains;
 *      - O a set of individual replicas, |O| <= faultBudget.maxOtherReplicas,
 *        containing no replica of a domain in D.
 *    Failed(D, O) = every replica of every domain in D, plus every replica in O.
 *    A replica set equal to Failed(D, O) for some legal (D, O) is an effective
 *    legal failure set. The properties depend only on effective sets.
 *
 * 4. Property 1 — intersection safety
 *    For every legal failure F, every qualifying read set R and every
 *    qualifying write set W:  (R ∩ W) \ Failed(F) != {}.
 *    Equivalently: no legal failure contains the whole of R ∩ W.
 *
 * 5. Property 2 — availability after failure
 *    For every legal failure F, the survivors S = replicas \ Failed(F) contain
 *    a qualifying read set and a qualifying write set. By upward closure this
 *    is equivalent to S itself qualifying for read and for write.
 *
 * Both properties are decided exactly over every effective legal failure set.
 * The search is reduced to maximal failures by monotonicity (proved in the
 * reports), never by sampling minimal-cardinality quorums and never by testing
 * domains independently. A work budget may stop the search; the unproven
 * property then reports `undetermined`, while any counterexample found earlier
 * is kept in the report.
 */

export type ReplicaId = string;
export type DomainName = string;
export type QuorumKind = "read" | "write";

export interface QuorumPolicy {
  /** Minimum total weight a qualifying set must reach. */
  readonly minWeight: number;
  /** Minimum number of distinct fault domains a qualifying set must touch. */
  readonly minDomains: number;
}

export interface FailureBudget {
  /** Maximum number of whole fault domains that may fail. */
  readonly maxDomains: number;
  /** Maximum number of additional, individually failed replicas. */
  readonly maxOtherReplicas: number;
}

export interface WorldSpec {
  /** Finite set of replica ids. Non-empty, unique, non-empty strings. */
  readonly replicas: ReplicaId[];
  /** Replica id -> fault domain. Exactly the replica ids as keys. */
  readonly faultDomains: Readonly<Record<ReplicaId, DomainName>>;
  /** Replica id -> non-negative safe-integer read weight. Exactly the replica ids as keys. */
  readonly readWeights: Readonly<Record<ReplicaId, number>>;
  /** Replica id -> non-negative safe-integer write weight. Exactly the replica ids as keys. */
  readonly writeWeights: Readonly<Record<ReplicaId, number>>;
  readonly readPolicy: QuorumPolicy;
  readonly writePolicy: QuorumPolicy;
  readonly faultBudget: FailureBudget;
}

/**
 * One recomputable legal failure witness. `otherFailedReplicas` never contains
 * a replica of a listed domain; the failed replicas are the union of the named
 * domains' members and the extra replicas.
 */
export interface FailureSet {
  readonly failedDomains: DomainName[];
  readonly otherFailedReplicas: ReplicaId[];
}

/** A concrete replica set measured against one operation's policy. */
export interface Capability {
  readonly kind: QuorumKind;
  readonly replicas: ReplicaId[];
  /** Sum of the operation's weights over `replicas`. */
  readonly totalWeight: number;
  /** Distinct fault domains touched by `replicas`. */
  readonly domains: DomainName[];
  readonly minWeight: number;
  readonly minDomains: number;
  readonly qualified: boolean;
  /** Max(0, threshold - actual) per criterion; both 0 when qualified. */
  readonly shortfall: { readonly weight: number; readonly domains: number };
}

/** A qualifying quorum witness, directly recomputable from the world. */
export interface QuorumWitness {
  readonly replicas: ReplicaId[];
  readonly totalWeight: number;
  readonly domains: DomainName[];
  readonly minWeight: number;
  readonly minDomains: number;
}

export interface Slack {
  /** totalWeight - minWeight. */
  readonly weight: number;
  /** distinctDomains - minDomains. */
  readonly domains: number;
}

/**
 * Description of the exact search reduction: what was examined and whether
 * every legal failure was covered.
 */
export interface Coverage {
  readonly strategy: "maximal-failure-sets";
  /** Why examining only maximal failures is exhaustive (not sampling). */
  readonly justification: string;
  /** Distinct effective maximal failure sets examined. */
  readonly examined: number;
  /** Distinct effective maximal failure sets that exist; null if not enumerated. */
  readonly total: number | null;
  /** True iff the enumeration finished and covered every legal failure. */
  readonly complete: boolean;
}

/** The surviving set closest to losing availability found while proving it. */
export interface TightestSurvivor {
  readonly failureSet: FailureSet;
  readonly failedReplicas: ReplicaId[];
  readonly survivors: ReplicaId[];
  readonly read: Capability;
  readonly write: Capability;
}

export type IntersectionDetail =
  | {
      readonly kind: "holds";
      readonly coverage: Coverage;
      /** Partition-search nodes expanded; each node decides one survivor subset. */
      readonly candidateChecks: number;
    }
  | {
      readonly kind: "violated";
      readonly failureSet: FailureSet;
      /** Union of the failed domains' members and extra replicas. */
      readonly failedReplicas: ReplicaId[];
      /** Replicas surviving the reported failure set. */
      readonly survivors: ReplicaId[];
      /** Qualifying read set; may include failed replicas (the property allows it). */
      readonly readQuorum: QuorumWitness;
      readonly writeQuorum: QuorumWitness;
      /** readQuorum.replicas ∩ writeQuorum.replicas. */
      readonly intersectionReplicas: ReplicaId[];
      /** Recomputed `intersectionReplicas ∩ survivors`; always empty. */
      readonly survivorsInIntersection: ReplicaId[];
      /** Maximal failures examined before (and including) the witness one. */
      readonly examinedFailureSets: number;
      readonly candidateChecks: number;
    }
  | {
      readonly kind: "undetermined";
      readonly reason: "budget-exhausted";
      readonly exhausted: "failure-sets" | "candidate-checks";
      readonly coverage: Coverage;
      readonly candidateChecks: number;
    };

export type AvailabilityDetail =
  | {
      readonly kind: "holds";
      readonly coverage: Coverage;
      /** Maximal legal failure with the smallest policy slack. */
      readonly tightest: TightestSurvivor;
    }
  | {
      readonly kind: "missing";
      readonly missing: "read" | "write" | "both";
      readonly failureSet: FailureSet;
      readonly failedReplicas: ReplicaId[];
      /** The whole surviving set, measured against both policies. */
      readonly survivors: ReplicaId[];
      readonly read: Capability;
      readonly write: Capability;
      readonly examinedFailureSets: number;
    }
  | {
      readonly kind: "undetermined";
      readonly reason: "budget-exhausted";
      readonly exhausted: "failure-sets";
      readonly coverage: Coverage;
      readonly examinedFailureSets: number;
    };

export type PropertyStatus = "holds" | "violated" | "undetermined";

export interface PropertyResult<Detail> {
  readonly property: "intersection" | "availability";
  readonly status: PropertyStatus;
  readonly detail: Detail;
}

export interface SearchBudget {
  /**
   * Max distinct effective maximal failure sets examined per property.
   * `0` = unlimited. Each property spends this budget independently.
   */
  readonly maxFailureSets: number;
  /**
   * Max partition-search nodes expanded while checking intersection, summed
   * over all failure sets. `0` = unlimited. Availability needs no such budget
   * because each failure set costs one direct measurement.
   */
  readonly maxCandidateChecks: number;
}

export interface BudgetUsage {
  readonly failureSetsExamined: number;
  readonly candidateChecks: number;
}

export interface VerificationReport {
  readonly intersection: PropertyResult<IntersectionDetail>;
  readonly availability: PropertyResult<AvailabilityDetail>;
  readonly budgetUsed: {
    readonly intersection: BudgetUsage;
    readonly availability: BudgetUsage;
  };
  /** Effective budget after defaults were merged in. */
  readonly budget: SearchBudget;
  readonly warnings: string[];
  readonly world: {
    readonly replicaCount: number;
    readonly domainCount: number;
    readonly domains: Array<{ readonly name: DomainName; readonly replicas: ReplicaId[] }>;
    readonly readTotalWeight: number;
    readonly writeTotalWeight: number;
    /** Whole-domain cap actually applied (clipped to the domain count). */
    readonly effectiveMaxDomains: number;
    readonly effectiveMaxOtherReplicas: number;
  };
}

export interface VerifyOptions {
  readonly budget?: Partial<SearchBudget>;
}

// ---------------------------------------------------------------------------
// Strategy switching (rolling migration between two read/write policies)
// ---------------------------------------------------------------------------

/**
 * One complete read/write policy generation: independent read and write
 * weights per replica plus the two qualification thresholds. Two generations
 * (`old` and `new`) share the same replica ids, fault domains and fault
 * budget; only the weights and thresholds differ.
 */
export interface StrategyWeights {
  readonly readWeights: Readonly<Record<ReplicaId, number>>;
  readonly writeWeights: Readonly<Record<ReplicaId, number>>;
  readonly readPolicy: QuorumPolicy;
  readonly writePolicy: QuorumPolicy;
}

/**
 * Input to the strategy-switch verifier. The replica placement and the fault
 * budget are shared by both generations; each generation supplies its own
 * weights and thresholds.
 */
export interface StrategySwitchSpec {
  readonly replicas: ReplicaId[];
  readonly faultDomains: Readonly<Record<ReplicaId, DomainName>>;
  readonly faultBudget: FailureBudget;
  readonly oldStrategy: StrategyWeights;
  readonly newStrategy: StrategyWeights;
}

/**
 * A mixing direction observed while the strategy rolls over:
 *  - `old-read/new-write`: an old-generation read meets a new-generation write
 *    (an "old read hits a new write");
 *  - `new-read/old-write`: a new-generation read meets an old-generation write
 *    (a "new read hits an old write").
 */
export type MixDirection = "old-read/new-write" | "new-read/old-write";

/** The two checks decided for a single (possibly mixed) policy world. */
export interface StrategyChecks {
  readonly intersection: PropertyResult<IntersectionDetail>;
  readonly availability: PropertyResult<AvailabilityDetail>;
}

/** The verdict for one standalone generation, judged by its own policy. */
export interface StrategyVerdict {
  readonly strategy: "old" | "new";
  readonly checks: StrategyChecks;
}

/** The verdict for one mixing direction under the shared fault budget. */
export interface MixVerdict {
  readonly direction: MixDirection;
  readonly checks: StrategyChecks;
}

/**
 * Full report of a strategy-switch verification.
 *
 * `self.old` and `self.new` judge each generation against its own policy.
 * `mixes` checks both mixing directions: for every allowed failure, whether
 * every cross-generation read/write pair still has a surviving common replica
 * (intersection safety) and whether the surviving replicas can still form the
 * read set and the write set of that mixed configuration (availability).
 * `overallStatus` is `violated` if any check is violated, otherwise
 * `undetermined` if any check is unproven, otherwise `holds`.
 */
export interface StrategySwitchReport {
  readonly self: {
    readonly old: StrategyVerdict;
    readonly new: StrategyVerdict;
  };
  readonly mixes: {
    readonly oldReadNewWrite: MixVerdict;
    readonly newReadOldWrite: MixVerdict;
  };
  readonly overallStatus: PropertyStatus;
  /** Effective budget after defaults were merged in. */
  readonly budget: SearchBudget;
  readonly world: {
    readonly replicaCount: number;
    readonly domainCount: number;
    readonly domains: Array<{ readonly name: DomainName; readonly replicas: ReplicaId[] }>;
    readonly effectiveMaxDomains: number;
    readonly effectiveMaxOtherReplicas: number;
  };
}
