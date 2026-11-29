/**
 * Property 2 — availability after failure.
 *
 * For a legal failure F, availability holds iff the survivor set S contains a
 * qualifying read set and a qualifying write set. Qualification is upward
 * closed in the replica set, so S contains such a set exactly when S itself
 * qualifies for that operation.
 *
 * Maximality: availability is monotone in the failed set (a larger failure
 * leaves a subset of survivors, and a subset of a non-qualifying set cannot
 * qualify). So it is enough to evaluate every maximal failure:
 *   - if all maximal failures are available, every legal failure (a subset of
 *     one of them) is available too;
 *   - if availability fails at a legal failure F', it also fails at any
 *     maximal F ⊇ F', so the maximal enumeration finds it.
 *
 * The reported witness is the maximal failure with the smallest policy slack
 * (weight and domain shortfall), i.e. the closest call to losing a quorum.
 */

import type { AvailabilityDetail, PropertyResult, SearchBudget, Slack } from "./types.ts";
import type { NormalizedWorld } from "./model.ts";
import { capability, slackOf } from "./quorum.ts";
import { describeFailure, maximalFailures, minimizeFailure } from "./failures.ts";
import type { MaximalFailure } from "./failures.ts";

const JUSTIFICATION =
  "Only maximal legal failures are examined. Every legal failure F' has Failed(F') ⊆ Failed(F) for a " +
  "maximal failure F, so its survivors are a superset of F's survivors. Qualification is upward closed, " +
  "which makes availability monotone in the failed set: if availability fails at F' it fails at F, and if " +
  "it holds at every maximal F it holds at every legal F'. The maximal enumeration therefore decides " +
  "availability for every legal failure.";

interface WorstCase {
  readonly maximal: MaximalFailure;
  readonly readSlack: Slack;
  readonly writeSlack: Slack;
}

function dominates(a: WorstCase, b: WorstCase): boolean {
  // `a` is a worse (tighter) witness than `b` when both slopes are smaller, or
  // equal on both and reached earlier in enumeration.
  const aw = Math.min(a.readSlack.weight, a.writeSlack.weight);
  const bw = Math.min(b.readSlack.weight, b.writeSlack.weight);
  const ad = Math.min(a.readSlack.domains, a.writeSlack.domains);
  const bd = Math.min(b.readSlack.domains, b.writeSlack.domains);
  if (aw !== bw) return aw < bw;
  return ad < bd;
}

/** Checks availability after failure exhaustively. */
export function checkAvailability(
  world: NormalizedWorld,
  budget: SearchBudget,
): PropertyResult<AvailabilityDetail> {
  let examined = 0;
  let worst: WorstCase | null = null;

  for (const maximal of maximalFailures(world)) {
    if (budget.maxFailureSets > 0 && examined >= budget.maxFailureSets) {
      return {
        property: "availability",
        status: "undetermined",
        detail: {
          kind: "undetermined",
          reason: "budget-exhausted",
          exhausted: "failure-sets",
          coverage: {
            strategy: "maximal-failure-sets",
            justification: JUSTIFICATION,
            examined,
            total: null,
            complete: false,
          },
          examinedFailureSets: examined,
        },
      };
    }
    examined += 1;

    const read = capability(world, "read", maximal.survivors);
    const write = capability(world, "write", maximal.survivors);
    if (!read.qualified || !write.qualified) {
      return buildMissing(world, maximal, examined, read, write);
    }
    const candidate: WorstCase = {
      maximal,
      readSlack: slackOf(read),
      writeSlack: slackOf(write),
    };
    if (worst === null || dominates(candidate, worst)) worst = candidate;
  }

  if (worst === null) {
    // Unreachable: maximalFailures always yields at least one failure (the
    // empty domain/extra combination with quotas possibly zero).
    throw new Error("Internal error: availability search examined no failure set");
  }

  const read = capability(world, "read", worst.maximal.survivors);
  const write = capability(world, "write", worst.maximal.survivors);
  return {
    property: "availability",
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
      tightest: {
        failureSet: worst.maximal.failure,
        failedReplicas: worst.maximal.failedReplicas,
        survivors: worst.maximal.survivors,
        read,
        write,
      },
    },
  };
}

function buildMissing(
  world: NormalizedWorld,
  maximal: MaximalFailure,
  examined: number,
  read: ReturnType<typeof capability>,
  write: ReturnType<typeof capability>,
): PropertyResult<AvailabilityDetail> {
  // Shrink the failure while it still loses the same capability/ies, so the
  // reported failure set is an inclusion-minimal witness.
  const loses = (candidate: ReturnType<typeof describeFailure>): boolean => {
    const r = capability(world, "read", candidate.survivors);
    const w = capability(world, "write", candidate.survivors);
    return (!read.qualified && !r.qualified) || (!write.qualified && !w.qualified);
  };
  let minimal = maximal;
  if (maximal.failure.failedDomains.length > 0 || maximal.failure.otherFailedReplicas.length > 0) {
    const shrunk = minimizeFailure(
      world,
      maximal.failure,
      (candidate) => loses(describeFailure(world, candidate)),
    );
    if (
      shrunk.failedDomains.length !== maximal.failure.failedDomains.length ||
      shrunk.otherFailedReplicas.length !== maximal.failure.otherFailedReplicas.length
    ) {
      minimal = describeFailure(world, shrunk);
    }
  }

  const survivors = minimal.survivors;
  const readCap = capability(world, "read", survivors);
  const writeCap = capability(world, "write", survivors);
  const missing =
    !readCap.qualified && !writeCap.qualified
      ? ("both" as const)
      : !readCap.qualified
        ? ("read" as const)
        : ("write" as const);

  return {
    property: "availability",
    status: "violated",
    detail: {
      kind: "missing",
      missing,
      failureSet: minimal.failure,
      failedReplicas: minimal.failedReplicas,
      survivors,
      read: readCap,
      write: writeCap,
      examinedFailureSets: examined,
    },
  };
}
