import type { PeakDetail, SelectionDecision } from "../src/types.ts";

/**
 * Recompute an endpoint's peak from a frozen `PeakDetail` at an arbitrary
 * time, independently of the router. This is the "auditor" implementation:
 * a decision must be reproducible from its own recorded formulas.
 */
export function recomputePeak(detail: PeakDetail, at: number): number {
  const decayed =
    detail.sampleMax === 0
      ? 0
      : detail.sampleMax *
        Math.exp(-(at - detail.checkpointAt) / detail.decayConstant);
  return Math.max(detail.baseline, decayed);
}

/** Recompute a candidate score from its frozen peak and dials. */
export function recomputeScore(candidate: SelectionDecision["candidates"][number]): number {
  return (candidate.peak.value * (candidate.inflight + 1)) / candidate.weight;
}

/**
 * Full replay check of a decision: each candidate's score matches the formula
 * from its frozen state, and the winner follows lower score then lower id.
 */
export function verifyDecision(decision: SelectionDecision): void {
  for (const candidate of decision.candidates) {
    const recomputed = recomputeScore(candidate);
    if (!almostEqual(recomputed, candidate.score)) {
      throw new Error(
        `candidate ${candidate.endpointId} score mismatch: ${candidate.score} vs ${recomputed}`,
      );
    }
    if (!almostEqual(candidate.peak.value, recomputePeak(candidate.peak, decision.at))) {
      throw new Error(
        `candidate ${candidate.endpointId} peak mismatch at decision time`,
      );
    }
  }
  const expected = expectedWinner(decision);
  if (decision.selected.endpointId !== expected) {
    throw new Error(
      `winner ${decision.selected.endpointId} should be ${expected}`,
    );
  }
  if (decision.selected.endpointId !== decision.candidates[decision.selectedIndex]?.endpointId) {
    throw new Error("selectedIndex does not point at the selected candidate");
  }
}

function expectedWinner(decision: SelectionDecision): string {
  let best = decision.candidates[0]!;
  for (const candidate of decision.candidates.slice(1)) {
    if (
      candidate.score < best.score ||
      (candidate.score === best.score && candidate.endpointId < best.endpointId)
    ) {
      best = candidate;
    }
  }
  return best.endpointId;
}

export function almostEqual(a: number, b: number, epsilon = 1e-9): boolean {
  if (a === b) return true;
  const scale = Math.max(1, Math.abs(a), Math.abs(b));
  return Math.abs(a - b) <= epsilon * scale;
}

/**
 * The explicit peak formula from the requirements, evaluated against a list
 * of accepted samples. Used to cross-check the router's incremental maximum.
 */
export function peakFromSamples(
  baseline: number,
  samples: ReadonlyArray<{ latency: number; completedAt: number }>,
  at: number,
  decayConstant: number,
): number {
  let peak = baseline;
  for (const sample of samples) {
    const value =
      sample.latency * Math.exp(-(at - sample.completedAt) / decayConstant);
    if (value > peak) peak = value;
  }
  return peak;
}
