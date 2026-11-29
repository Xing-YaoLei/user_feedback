/**
 * Caller adapter utilities.
 *
 * Real deployments do not hand the estimator four raw integers. They have:
 *   - local timestamps in nanoseconds since boot, often beyond 2^53
 *   - remote timestamps in the peer's own epoch
 *   - clocks that may run at slightly different rates
 *
 * These helpers convert from a caller's own wire format into exact Rational
 * inputs without ever routing a timestamp through a float. They are small on
 * purpose: everything they produce is still exact, and the estimator keeps
 * owning all conservatism.
 */

import { Rational } from "../src/rational.ts";
import type { RationalInput } from "../src/rational.ts";
import type { ProbeInput } from "../src/probe.ts";

export interface WireProbe {
  readonly id: string;
  /** Local send instant, e.g. a nanosecond count as a decimal string. */
  readonly localSend: string;
  readonly remoteReceive: string;
  readonly remoteSend: string;
  readonly localReceive: string;
}

/**
 * Adapt a wire record straight into a ProbeInput.
 * Strings are parsed as exact decimals by the estimator; no float is involved.
 */
export function wireToProbeInput(wire: WireProbe): ProbeInput {
  return {
    id: wire.id,
    localSend: wire.localSend,
    remoteReceive: wire.remoteReceive,
    remoteSend: wire.remoteSend,
    localReceive: wire.localReceive,
  };
}

/**
 * Convert a microsecond counter to a nanosecond Rational, exactly.
 * e.g. microsToNanos("1234567") === Rational 1_234_567_000 ns
 */
export function microsToNanos(microseconds: string | bigint): Rational {
  return Rational.from(microseconds).mul(1000);
}

/**
 * Convert any duration expressed in a sub-unit to its exact Rational value in
 * the target unit, e.g. `rateFromPartsPerMillion(999_000)` gives 0.999.
 */
export function rateFromPartsPerMillion(parts: string | bigint): Rational {
  return Rational.from(parts).div(1_000_000);
}

/**
 * Build the rate bounds for a clock that may drift by `driftPpm` parts per
 * million away from nominalRate. Returns exact rationals.
 */
export function driftBounds(nominalRate: RationalInput, driftPpm: string | bigint): {
  minRate: Rational;
  maxRate: Rational;
} {
  const nominal = Rational.from(nominalRate);
  const drift = rateFromPartsPerMillion(driftPpm);
  return {
    minRate: nominal.mul(Rational.ONE.sub(drift)),
    maxRate: nominal.mul(Rational.ONE.add(drift)),
  };
}

/**
 * A caller-side deadline expressed in the peer's clock, converted to an exact
 * Rational that can be passed to queryLatestSafeLocal.
 */
export function remoteDeadline(epochNanos: string | bigint): Rational {
  return Rational.from(epochNanos);
}
