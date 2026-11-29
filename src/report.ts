/**
 * Human-readable rendering of a verification report.
 *
 * The text output is written so that every failure witness can be recomputed by
 * hand from the printed failure set, read set and write set.
 */

import type {
  VerificationReport,
  PropertyResult,
  Capability,
  FailureSet,
  StrategySwitchReport,
  StrategyChecks,
} from "./types.ts";

function fmtSet(values: readonly string[]): string {
  return values.length === 0 ? "{}" : `{${values.join(", ")}}`;
}

function renderFailure(failure: FailureSet, failedReplicas: readonly string[], indent: string): string[] {
  return [
    `${indent}whole domains failed : ${fmtSet(failure.failedDomains)}`,
    `${indent}other replicas failed: ${fmtSet(failure.otherFailedReplicas)}`,
    `${indent}failed replica union : ${fmtSet(failedReplicas)}`,
  ];
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function renderCapability(cap: Capability, indent: string): string {
  if (cap.qualified) {
    return (
      `${indent}${cap.kind.padEnd(5)} QUALIFIED: weight ${cap.totalWeight}/${cap.minWeight}, ` +
      `domains ${cap.domains.length}/${cap.minDomains}`
    );
  }
  return (
    `${indent}${cap.kind.padEnd(5)} SHORT: weight ${cap.totalWeight}/${cap.minWeight} ` +
      `(short by ${cap.shortfall.weight}), domains ${cap.domains.length}/${cap.minDomains} ` +
      `(short by ${cap.shortfall.domains})`
  );
}

function renderIntersection(result: PropertyResult<VerificationReport["intersection"]["detail"]>): string[] {
  const detail = result.detail;
  const lines: string[] = [`INTERSECTION SAFETY: ${result.status.toUpperCase()}`];
  if (detail.kind === "holds") {
    lines.push(
      `  Proved over all ${plural(detail.coverage.examined, "maximal legal failure set")} ` +
        `(complete: ${detail.coverage.complete}); ${plural(detail.candidateChecks, "partition-search node")} examined.`,
    );
  } else if (detail.kind === "violated") {
    lines.push("  Counterexample (recompute directly from these sets):");
    lines.push(...renderFailure(detail.failureSet, detail.failedReplicas, "  "));
    lines.push(`  read quorum     : ${fmtSet(detail.readQuorum.replicas)}`);
    lines.push(
      `                    weight ${detail.readQuorum.totalWeight}/${detail.readQuorum.minWeight}, ` +
        `domains ${fmtSet(detail.readQuorum.domains)} (${detail.readQuorum.domains.length}/${detail.readQuorum.minDomains})`,
    );
    lines.push(`  write quorum    : ${fmtSet(detail.writeQuorum.replicas)}`);
    lines.push(
      `                    weight ${detail.writeQuorum.totalWeight}/${detail.writeQuorum.minWeight}, ` +
        `domains ${fmtSet(detail.writeQuorum.domains)} (${detail.writeQuorum.domains.length}/${detail.writeQuorum.minDomains})`,
    );
    lines.push(`  intersection    : ${fmtSet(detail.intersectionReplicas)}`);
    lines.push(`  surviving there : ${fmtSet(detail.survivorsInIntersection)}  <- must be empty`);
    lines.push(
      "  Every replica shared by the two quorums is inside the failure set, " +
        "so no shared replica survives.",
    );
  } else {
    lines.push(
      `  UNPROVEN: budget exhausted (${detail.exhausted}) after ` +
        `${plural(detail.coverage.examined, "failure set")} and ` +
        `${plural(detail.candidateChecks, "node")}. Not a proof of safety.`,
    );
  }
  return lines;
}

function renderAvailability(result: PropertyResult<VerificationReport["availability"]["detail"]>): string[] {
  const detail = result.detail;
  const lines: string[] = [`POST-FAILURE AVAILABILITY: ${result.status.toUpperCase()}`];
  if (detail.kind === "holds") {
    lines.push(
      `  Proved over all ${plural(detail.coverage.examined, "maximal legal failure set")} ` +
        `(complete: ${detail.coverage.complete}).`,
    );
    lines.push("  Tightest surviving set (smallest slack):");
    lines.push(...renderFailure(detail.tightest.failureSet, detail.tightest.failedReplicas, "  "));
    lines.push(`  survivors       : ${fmtSet(detail.tightest.survivors)}`);
    lines.push(renderCapability(detail.tightest.read, "  "));
    lines.push(renderCapability(detail.tightest.write, "  "));
  } else if (detail.kind === "missing") {
    lines.push(`  Counterexample (capability missing: ${detail.missing.toUpperCase()}):`);
    lines.push(...renderFailure(detail.failureSet, detail.failedReplicas, "  "));
    lines.push(`  survivors       : ${fmtSet(detail.survivors)}`);
    lines.push(renderCapability(detail.read, "  "));
    lines.push(renderCapability(detail.write, "  "));
    lines.push(
      `  The whole surviving set fails to form a qualifying ${detail.missing === "both" ? "read and write" : detail.missing} quorum.`,
    );
  } else {
    lines.push(
      `  UNPROVEN: budget exhausted after ${plural(detail.coverage.examined, "failure set")}. ` +
        `Not a proof of availability.`,
    );
  }
  return lines;
}

/** Renders a full report as a string suitable for a terminal or a log. */
export function formatReport(report: VerificationReport, options?: { readonly verbose?: boolean }): string {
  const verbose = options?.verbose ?? false;
  const lines: string[] = [];

  lines.push("=== Quorum policy verification ===");
  lines.push(
    `World: ${report.world.replicaCount} replicas in ${report.world.domainCount} domain(s); ` +
      `read total weight ${report.world.readTotalWeight}, write total weight ${report.world.writeTotalWeight}.`,
  );
  lines.push(
    `Failure budget: at most ${report.world.effectiveMaxDomains} whole domain(s) ` +
      `+ at most ${report.world.effectiveMaxOtherReplicas} other replica(s).`,
  );
  if (verbose) {
    for (const domain of report.world.domains) {
      lines.push(`  domain ${domain.name}: ${fmtSet(domain.replicas)}`);
    }
  }
  for (const warning of report.warnings) lines.push(`WARNING: ${warning}`);
  lines.push("");
  lines.push(...renderIntersection(report.intersection));
  lines.push("");
  lines.push(...renderAvailability(report.availability));
  lines.push("");
  lines.push(
    `Work: intersection ${report.budgetUsed.intersection.failureSetsExamined} failure set(s) / ` +
      `${report.budgetUsed.intersection.candidateChecks} node(s); availability ` +
      `${report.budgetUsed.availability.failureSetsExamined} failure set(s). ` +
      `Budget: ${report.budget.maxFailureSets === 0 ? "unlimited" : report.budget.maxFailureSets} failure set(s), ` +
      `${report.budget.maxCandidateChecks === 0 ? "unlimited" : report.budget.maxCandidateChecks} node(s).`,
  );
  return lines.join("\n");
}

function renderChecks(checks: StrategyChecks, indent: string): string[] {
  const intersectionLines = renderIntersection(checks.intersection).map((line) => indent + line);
  const availabilityLines = renderAvailability(checks.availability).map((line) => indent + line);
  return [...intersectionLines, "", ...availabilityLines];
}

/**
 * Renders a strategy-switch report. Every section keeps the recomputable
 * witness layout of the single-policy report; the mixing-direction headings
 * identify which generation supplies the read side and which the write side.
 */
export function formatStrategySwitchReport(
  report: StrategySwitchReport,
  options?: { readonly verbose?: boolean },
): string {
  const verbose = options?.verbose ?? false;
  const lines: string[] = [];

  lines.push("=== Strategy-switch verification ===");
  lines.push(
    `Shared world: ${report.world.replicaCount} replicas in ${report.world.domainCount} domain(s).`,
  );
  lines.push(
    `Failure budget: at most ${report.world.effectiveMaxDomains} whole domain(s) ` +
      `+ at most ${report.world.effectiveMaxOtherReplicas} other replica(s).`,
  );
  if (verbose) {
    for (const domain of report.world.domains) {
      lines.push(`  domain ${domain.name}: ${fmtSet(domain.replicas)}`);
    }
  }
  lines.push("");
  lines.push("--- Each generation judged by its own policy ---");
  lines.push("OLD STRATEGY:");
  lines.push(...renderChecks(report.self.old.checks, "  "));
  lines.push("");
  lines.push("NEW STRATEGY:");
  lines.push(...renderChecks(report.self.new.checks, "  "));
  lines.push("");
  lines.push("--- Mixed-generation operations during the rollover ---");
  lines.push(`MIX DIRECTION: ${report.mixes.oldReadNewWrite.direction} (old read may hit a new write):`);
  lines.push(...renderChecks(report.mixes.oldReadNewWrite.checks, "  "));
  lines.push("");
  lines.push(`MIX DIRECTION: ${report.mixes.newReadOldWrite.direction} (new read may hit an old write):`);
  lines.push(...renderChecks(report.mixes.newReadOldWrite.checks, "  "));
  lines.push("");
  lines.push(
    `Budget per configuration: ${report.budget.maxFailureSets === 0 ? "unlimited" : report.budget.maxFailureSets} ` +
      `failure set(s), ${report.budget.maxCandidateChecks === 0 ? "unlimited" : report.budget.maxCandidateChecks} node(s).`,
  );
  lines.push(`OVERALL: ${report.overallStatus.toUpperCase()}`);
  return lines.join("\n");
}
