/**
 * Top-level verifier: validates the world, then checks both properties.
 */

import type { VerificationReport, VerifyOptions, WorldSpec, StrategySwitchReport, StrategySwitchSpec, SearchBudget } from "./types.ts";
import { normalizeWorld, resolveBudget, PolicyModelError } from "./model.ts";
import type { NormalizedWorld } from "./model.ts";
import { checkIntersection } from "./intersection.ts";
import { checkAvailability } from "./availability.ts";
import { verifyStrategySwitch as runStrategySwitch, normalizeStrategySwitch } from "./strategy-switch.ts";

export interface Verifier {
  readonly world: NormalizedWorld;
  verify(options?: VerifyOptions): VerificationReport;
}

/** Builds a reusable verifier after validating the world once. */
export function createVerifier(spec: WorldSpec): Verifier {
  const world = normalizeWorld(spec);
  return {
    world,
    verify(options?: VerifyOptions): VerificationReport {
      return verifyWorld(world, options);
    },
  };
}

/** One-shot verification convenience wrapper. */
export function verify(spec: WorldSpec, options?: VerifyOptions): VerificationReport {
  return verifyWorld(normalizeWorld(spec), options);
}

/**
 * Strategy-switch verification for a rolling migration between two
 * read/write policies over a shared replica placement and fault budget.
 *
 * Judges each generation against its own weights and thresholds, then checks
 * both mixing directions (`old-read/new-write` and `new-read/old-write`):
 * for every allowed failure the cross-generation read/write sets must keep a
 * surviving common member, and the surviving replicas must still be able to
 * form each side of the mixed configuration. See `src/strategy-switch.ts` for
 * the full semantics and witness layout.
 */
export function verifyStrategySwitch(
  spec: StrategySwitchSpec,
  options?: { readonly budget?: Partial<SearchBudget> },
): StrategySwitchReport {
  return runStrategySwitch(spec, options);
}

export { normalizeStrategySwitch };

function verifyWorld(world: NormalizedWorld, options?: VerifyOptions): VerificationReport {
  const budget = resolveBudget(options?.budget);
  const warnings = collectWarnings(world);

  const intersection = checkIntersection(world, budget);
  const availability = checkAvailability(world, budget);

  return {
    intersection,
    availability,
    budgetUsed: {
      intersection: {
        failureSetsExamined: detailFailureSets(intersection.detail),
        candidateChecks: detailCandidateChecks(intersection.detail),
      },
      availability: {
        failureSetsExamined: detailAvailabilityFailureSets(availability.detail),
        candidateChecks: 0,
      },
    },
    budget,
    warnings,
    world: {
      replicaCount: world.replicas.length,
      domainCount: world.domains.length,
      domains: world.domains.map((name) => ({
        name,
        replicas: [...(world.replicasOfDomain.get(name) ?? [])],
      })),
      readTotalWeight: world.readTotalWeight,
      writeTotalWeight: world.writeTotalWeight,
      effectiveMaxDomains: Math.min(world.maxDomains, world.domains.length),
      effectiveMaxOtherReplicas: world.maxOtherReplicas,
    },
  };
}

function detailFailureSets(detail: ReturnType<typeof checkIntersection>["detail"]): number {
  switch (detail.kind) {
    case "holds":
      return detail.coverage.examined;
    case "violated":
      return detail.examinedFailureSets;
    case "undetermined":
      return detail.coverage.examined;
  }
}

function detailCandidateChecks(detail: ReturnType<typeof checkIntersection>["detail"]): number {
  switch (detail.kind) {
    case "holds":
    case "violated":
    case "undetermined":
      return detail.candidateChecks;
  }
}

function detailAvailabilityFailureSets(
  detail: ReturnType<typeof checkAvailability>["detail"],
): number {
  switch (detail.kind) {
    case "holds":
      return detail.coverage.examined;
    case "missing":
      return detail.examinedFailureSets;
    case "undetermined":
      return detail.examinedFailureSets;
  }
}

/**
 * Non-fatal observations. These never change a verdict; they flag inputs whose
 * policies make some quorum family empty, which tends to be a configuration bug.
 */
function collectWarnings(world: NormalizedWorld): string[] {
  const warnings: string[] = [];

  const readDomainCeiling = countDomainsWithPositiveWeight(world, "read");
  const writeDomainCeiling = countDomainsWithPositiveWeight(world, "write");

  if (world.readPolicy.minDomains > readDomainCeiling) {
    warnings.push(
      `readPolicy.minDomains is ${world.readPolicy.minDomains}, but only ${readDomainCeiling} ` +
        "fault domain(s) contain any positive read weight; no read quorum can exist.",
    );
  }
  if (world.writePolicy.minDomains > writeDomainCeiling) {
    warnings.push(
      `writePolicy.minDomains is ${world.writePolicy.minDomains}, but only ${writeDomainCeiling} ` +
        "fault domain(s) contain any positive write weight; no write quorum can exist.",
    );
  }
  if (world.readPolicy.minWeight > world.readTotalWeight) {
    warnings.push(
      `readPolicy.minWeight is ${world.readPolicy.minWeight}, exceeding the total read weight ` +
        `${world.readTotalWeight}; no read quorum can exist.`,
    );
  }
  if (world.writePolicy.minWeight > world.writeTotalWeight) {
    warnings.push(
      `writePolicy.minWeight is ${world.writePolicy.minWeight}, exceeding the total write weight ` +
        `${world.writeTotalWeight}; no write quorum can exist.`,
    );
  }
  if (world.readPolicy.minWeight === 0 && world.readPolicy.minDomains === 0) {
    warnings.push("readPolicy uses zero thresholds; the empty set is a read quorum.");
  }
  if (world.writePolicy.minWeight === 0 && world.writePolicy.minDomains === 0) {
    warnings.push("writePolicy uses zero thresholds; the empty set is a write quorum.");
  }
  if (world.maxDomains >= world.domains.length) {
    warnings.push(
      `faultBudget.maxDomains (${world.maxDomains}) is at least the domain count ` +
        `(${world.domains.length}); a single allowed failure can take every domain.`,
    );
  }
  if (world.maxOtherReplicas >= world.replicas.length) {
    warnings.push(
      `faultBudget.maxOtherReplicas (${world.maxOtherReplicas}) is at least the replica count ` +
        `(${world.replicas.length}); a single allowed failure can take every replica.`,
    );
  }
  return warnings;
}

function countDomainsWithPositiveWeight(world: NormalizedWorld, kind: "read" | "write"): number {
  const domains = new Set<string>();
  for (const replica of world.replicas) {
    const weight = (kind === "read" ? world.readWeight : world.writeWeight).get(replica) ?? 0;
    if (weight > 0) domains.add(world.domainOf.get(replica)!);
  }
  return domains.size;
}

export { PolicyModelError };
