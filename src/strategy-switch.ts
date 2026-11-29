/**
 * Strategy-switch verification for a rolling migration between two
 * read/write quorum policies over the same replicas and fault budget.
 *
 * During a gradual replacement of the read/write quorum strategy, an
 * old-generation operation can meet a new-generation one and vice versa:
 *
 *   - old read may hit a new write (`old-read/new-write`);
 *   - new read may hit an old write (`new-read/old-write`).
 *
 * This module decides three things exactly, reusing the single-policy engine
 * unchanged:
 *
 * 1. Each generation judged by its own policy. A "world" is built from the
 *    shared replicas/fault domains/budget and the generation's own weights and
 *    thresholds, then both properties are checked with `checkIntersection` /
 *    `checkAvailability`.
 * 2. Each mixing direction. The mixed world takes the read weights and read
 *    policy from one generation and the write weights and write policy from
 *    the other. Intersection safety on that world means: for every legal
 *    failure F, every read quorum R and every write quorum W (now drawn from
 *    different generations) have a common replica outside F. Availability
 *    means: for every legal failure F, the surviving replicas can form both
 *    qualifying sets of the mixed configuration.
 * 3. Budget handling. Each of the four configurations receives the full
 *    caller budget independently (the same convention as the two properties
 *    within one `verify` run). A budget stop marks the unproven check
 *    `undetermined`; a counterexample found first is always retained by the
 *    underlying engine and therefore kept here too.
 *
 * Every failed check carries a recomputable witness in its `detail`:
 * intersection failures report the failure set, both quorum sets, their
 * intersection and the (empty) surviving intersection; availability failures
 * report the failure set, the survivors and both capability measurements.
 * The mixing direction is reported on the enclosing `MixVerdict`.
 */

import type {
  IntersectionDetail,
  AvailabilityDetail,
  PropertyResult,
  PropertyStatus,
  SearchBudget,
  StrategyChecks,
  StrategySwitchReport,
  StrategySwitchSpec,
  StrategyWeights,
  WorldSpec,
} from "./types.ts";
import { normalizeWorld, PolicyModelError, resolveBudget } from "./model.ts";
import type { NormalizedWorld } from "./model.ts";
import { checkIntersection } from "./intersection.ts";
import { checkAvailability } from "./availability.ts";
import { compareStrings } from "./model.ts";

/** A normalized switch input: the shared placement plus both generations. */
export interface NormalizedSwitch {
  readonly replicas: NormalizedWorld["replicas"];
  readonly domains: NormalizedWorld["domains"];
  readonly replicasOfDomain: NormalizedWorld["replicasOfDomain"];
  readonly domainOf: NormalizedWorld["domainOf"];
  readonly maxDomains: number;
  readonly maxOtherReplicas: number;
  readonly old: NormalizedWorld;
  readonly new: NormalizedWorld;
}

function fail(message: string): never {
  throw new PolicyModelError(`Invalid strategy switch: ${message}`);
}

function describe(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Object.is(value, -0) ? "-0" : String(value);
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function assertPlainRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`${label} must be a plain object, got ${describe(value)}`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    fail(`${label} must be a plain object`);
  }
}

function checkKeys(raw: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(raw)) {
    if (!allowedSet.has(key)) fail(`${label} has unknown field ${JSON.stringify(key)}`);
  }
}

/**
 * Validates the outer switch shape and then validates every constructed
 * single-policy world through {@link normalizeWorld}, so all weight/policy/
 * budget invariants are enforced exactly as in `verify`.
 */
export function normalizeStrategySwitch(spec: StrategySwitchSpec): NormalizedSwitch {
  assertPlainRecord(spec, "strategy switch");
  checkKeys(
    spec,
    ["replicas", "faultDomains", "faultBudget", "oldStrategy", "newStrategy"],
    "strategy switch",
  );
  if (!Array.isArray(spec.replicas) || spec.replicas.length === 0) {
    fail("replicas must be a non-empty array of replica ids");
  }
  assertPlainRecord(spec.faultDomains, "faultDomains");
  assertPlainRecord(spec.faultBudget, "faultBudget");
  checkKeys(spec.faultBudget, ["maxDomains", "maxOtherReplicas"], "faultBudget");
  assertPlainRecord(spec.oldStrategy, "oldStrategy");
  assertPlainRecord(spec.newStrategy, "newStrategy");
  for (const label of ["oldStrategy", "newStrategy"] as const) {
    checkKeys(spec[label], ["readWeights", "writeWeights", "readPolicy", "writePolicy"], label);
  }

  const shared: Pick<WorldSpec, "replicas" | "faultDomains" | "faultBudget"> = {
    replicas: spec.replicas,
    faultDomains: spec.faultDomains,
    faultBudget: spec.faultBudget,
  };

  const buildWorld = (strategy: StrategyWeights, label: string): NormalizedWorld => {
    try {
      return normalizeWorld({
        ...shared,
        readWeights: strategy.readWeights,
        writeWeights: strategy.writeWeights,
        readPolicy: strategy.readPolicy,
        writePolicy: strategy.writePolicy,
      });
    } catch (error) {
      if (error instanceof PolicyModelError) {
        // Re-tag the message so the failing generation is identifiable while
        // preserving the precise inner cause.
        throw new PolicyModelError(error.message.replace("Invalid world:", `Invalid world in ${label}:`));
      }
      throw error;
    }
  };

  const oldWorld = buildWorld(spec.oldStrategy, "oldStrategy");
  const newWorld = buildWorld(spec.newStrategy, "newStrategy");

  // normalizeWorld sorts deterministically; both generations must describe the
  // same replica placement (the outer validation makes this guaranteed, the
  // check is a defensive invariant).
  if (
    JSON.stringify(oldWorld.replicas) !== JSON.stringify(newWorld.replicas) ||
    JSON.stringify([...oldWorld.domains].sort(compareStrings)) !==
      JSON.stringify([...newWorld.domains].sort(compareStrings))
  ) {
    fail("oldStrategy and newStrategy must describe the same replicas and fault domains");
  }

  return Object.freeze({
    replicas: oldWorld.replicas,
    domains: oldWorld.domains,
    replicasOfDomain: oldWorld.replicasOfDomain,
    domainOf: oldWorld.domainOf,
    maxDomains: oldWorld.maxDomains,
    maxOtherReplicas: oldWorld.maxOtherReplicas,
    old: oldWorld,
    new: newWorld,
  });
}

/**
 * Builds a mixed-policy world: read side from `readGeneration`, write side
 * from `writeGeneration`, over the shared placement and fault budget.
 */
function mixedWorld(
  input: NormalizedSwitch,
  readGeneration: NormalizedWorld,
  writeGeneration: NormalizedWorld,
): NormalizedWorld {
  return normalizeWorld({
    replicas: [...input.replicas],
    faultDomains: Object.fromEntries(
      input.replicas.map((replica) => [replica, input.domainOf.get(replica)!]),
    ),
    readWeights: Object.fromEntries(
      input.replicas.map((replica) => [replica, readGeneration.readWeight.get(replica)!]),
    ),
    writeWeights: Object.fromEntries(
      input.replicas.map((replica) => [replica, writeGeneration.writeWeight.get(replica)!]),
    ),
    readPolicy: readGeneration.readPolicy,
    writePolicy: writeGeneration.writePolicy,
    faultBudget: {
      maxDomains: input.maxDomains,
      maxOtherReplicas: input.maxOtherReplicas,
    },
  });
}

function runChecks(world: NormalizedWorld, budget: SearchBudget): StrategyChecks {
  const intersection: PropertyResult<IntersectionDetail> = checkIntersection(world, budget);
  const availability: PropertyResult<AvailabilityDetail> = checkAvailability(world, budget);
  return Object.freeze({ intersection, availability });
}

function worstStatus(statuses: readonly PropertyStatus[]): PropertyStatus {
  if (statuses.includes("violated")) return "violated";
  if (statuses.includes("undetermined")) return "undetermined";
  return "holds";
}

/**
 * Verifies a strategy switch: both generations on their own policy and both
 * mixing directions, all under the shared fault budget.
 *
 * Throws {@link PolicyModelError} on malformed input. The budget applies
 * independently to every configuration and to each of the two properties, so
 * an exhausted budget only ever produces `undetermined`, never a fake `holds`;
 * witnesses found before exhaustion are retained.
 */
export function verifyStrategySwitch(
  spec: StrategySwitchSpec,
  options?: { readonly budget?: Partial<SearchBudget> },
): StrategySwitchReport {
  const input = normalizeStrategySwitch(spec);
  const budget = resolveBudget(options?.budget);

  const oldChecks = runChecks(input.old, budget);
  const newChecks = runChecks(input.new, budget);

  const oldReadNewWriteWorld = mixedWorld(input, input.old, input.new);
  const newReadOldWriteWorld = mixedWorld(input, input.new, input.old);

  const oldReadNewWrite = Object.freeze({
    direction: "old-read/new-write" as const,
    checks: runChecks(oldReadNewWriteWorld, budget),
  });
  const newReadOldWrite = Object.freeze({
    direction: "new-read/old-write" as const,
    checks: runChecks(newReadOldWriteWorld, budget),
  });

  const overallStatus = worstStatus([
    oldChecks.intersection.status,
    oldChecks.availability.status,
    newChecks.intersection.status,
    newChecks.availability.status,
    oldReadNewWrite.checks.intersection.status,
    oldReadNewWrite.checks.availability.status,
    newReadOldWrite.checks.intersection.status,
    newReadOldWrite.checks.availability.status,
  ]);

  return Object.freeze({
    self: Object.freeze({
      old: Object.freeze({ strategy: "old" as const, checks: oldChecks }),
      new: Object.freeze({ strategy: "new" as const, checks: newChecks }),
    }),
    mixes: Object.freeze({ oldReadNewWrite, newReadOldWrite }),
    overallStatus,
    budget,
    world: Object.freeze({
      replicaCount: input.replicas.length,
      domainCount: input.domains.length,
      domains: input.domains.map((name) => ({
        name,
        replicas: [...(input.replicasOfDomain.get(name) ?? [])],
      })),
      effectiveMaxDomains: Math.min(input.maxDomains, input.domains.length),
      effectiveMaxOtherReplicas: input.maxOtherReplicas,
    }),
  });
}
