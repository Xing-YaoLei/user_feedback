import type { PeakDetail } from "./types.ts";

/**
 * The peak latency of an endpoint as a function of time.
 *
 *     peak(t) = max(baseline, sampleMax * exp(-(t - checkpointAt) / tau))
 *
 * `sampleMax` is the maximum over all accepted samples of
 * `latency * exp(-(checkpointAt - completedAt) / tau)`. All samples decay by
 * the same factor, so evaluating this expression at `t` gives exactly
 *
 *     max(baseline, max_i latency_i * exp(-(t - completedAt_i) / tau))
 *
 * which is the required formula, including for late-arriving samples.
 *
 * The expression is valid for `t` before the checkpoint too: the exponent
 * just becomes positive, recovering the peak as it was at that instant.
 */
export function peakAt(detail: PeakDetail, t: number): number {
  const decayed =
    detail.sampleMax === 0
      ? 0
      : detail.sampleMax *
        Math.exp(-(t - detail.checkpointAt) / detail.decayConstant);
  return Math.max(detail.baseline, decayed);
}

/** The score used to order candidates: `peak * (inflight + 1) / weight`. */
export function scoreOf(peak: number, inflight: number, weight: number): number {
  return (peak * (inflight + 1)) / weight;
}

/**
 * Candidate ordering: lower score wins; equal scores are broken by the lower
 * endpoint id. Returns a negative number when `a` should be preferred.
 */export function compareScoreThenId(
  a: { endpointId: string; score: number },
  b: { endpointId: string; score: number },
): number {
  if (a.score < b.score) return -1;
  if (a.score > b.score) return 1;
  if (a.endpointId < b.endpointId) return -1;
  if (a.endpointId > b.endpointId) return 1;
  return 0;
}
