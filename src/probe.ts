/**
 * Probe parsing, canonicalisation and the constraints each probe induces.
 *
 * A probe records four instants:
 *
 *   localSend      (L_s) — local clock when the request left
 *   remoteReceive  (R_r) — remote clock when the request arrived
 *   remoteSend     (R_s) — remote clock when the reply left
 *   localReceive   (L_r) — local clock when the reply arrived
 *
 * Under the model  remote = rate * local + offset  with rate > 0, the link
 * only guarantees non-negative delay. Writing d_forward, d_back >= 0 for the
 * two legs:
 *
 *   R_r = rate * localSend    + offset + d_forward  =>  rate*localSend  + offset <= R_r
 *   L_r = rate * localReceive + offset + d_back     => -rate*localReceive - offset <= -R_s
 *
 * We deliberately never assume d_forward == d_back (no symmetric-round-trip
 * assumption). Each leg contributes an independent one-sided constraint, so
 * the model can only ever be conservative about the relation.
 */

import { ClockModelError } from "./errors.ts";
import type { HalfPlane } from "./geometry.ts";
import { Rational } from "./rational.ts";
import type { RationalInput } from "./rational.ts";

export type InstantInput = RationalInput;

/**
 * One observation as supplied by the caller. Timestamps may be bigint,
 * decimal strings, fractions, safe integers, or Rational instances.
 */
export interface ProbeInput {
  readonly id: string;
  readonly localSend: InstantInput;
  readonly remoteReceive: InstantInput;
  readonly remoteSend: InstantInput;
  readonly localReceive: InstantInput;
}

export interface Probe {
  readonly id: string;
  readonly localSend: Rational;
  readonly remoteReceive: Rational;
  readonly remoteSend: Rational;
  readonly localReceive: Rational;
  /** Stable canonical text used for exact duplicate detection. */
  readonly fingerprint: string;
}

export interface SchedulingBounds {
  readonly minRate: Rational;
  readonly maxRate: Rational;
  readonly minOffset: Rational;
  readonly maxOffset: Rational;
}

const PROBE_FIELDS: ReadonlyArray<readonly [keyof ProbeInput, string]> = [
  ["localSend", "localSend"],
  ["remoteReceive", "remoteReceive"],
  ["remoteSend", "remoteSend"],
  ["localReceive", "localReceive"],
];

function readInstant(value: InstantInput, label: string): Rational {
  try {
    return Rational.from(value, label);
  } catch (error) {
    throw new ClockModelError("BAD_TIMESTAMP", `invalid ${label}: ${(error as Error).message}`, {
      field: label,
    });
  }
}

function readBound(value: InstantInput, label: string): Rational {
  try {
    return Rational.from(value, label);
  } catch (error) {
    throw new ClockModelError("BAD_BOUND", `invalid ${label}: ${(error as Error).message}`, {
      field: label,
    });
  }
}

export function parseBounds(input: {
  minRate: InstantInput;
  maxRate: InstantInput;
  minOffset: InstantInput;
  maxOffset: InstantInput;
}): SchedulingBounds {
  const minRate = readBound(input.minRate, "minRate");
  const maxRate = readBound(input.maxRate, "maxRate");
  const minOffset = readBound(input.minOffset, "minOffset");
  const maxOffset = readBound(input.maxOffset, "maxOffset");

  if (minRate.lte(Rational.ZERO)) {
    throw new ClockModelError(
      "RATE_MUST_BE_POSITIVE",
      "minRate must be strictly positive: the remote clock advances with the local clock",
    );
  }
  if (maxRate.lt(minRate)) {
    throw new ClockModelError("RATE_RANGE_INVERTED", "maxRate must be >= minRate");
  }
  if (maxOffset.lt(minOffset)) {
    throw new ClockModelError("OFFSET_RANGE_INVERTED", "maxOffset must be >= minOffset");
  }

  return { minRate, maxRate, minOffset, maxOffset };
}

/**
 * Validate and canonicalise one raw probe. Throws ClockModelError with a
 * stable code; the estimator turns that into a rejection result.
 */
export function normalizeProbe(input: ProbeInput): Probe {
  if (input === null || typeof input !== "object") {
    throw new ClockModelError("MALFORMED_PROBE", "probe must be an object");
  }
  if (typeof input.id !== "string" || input.id.length === 0) {
    throw new ClockModelError("MALFORMED_PROBE_ID", "probe id must be a non-empty string");
  }

  const parsed = new Map<string, Rational>();
  for (const [key, label] of PROBE_FIELDS) {
    parsed.set(label, readInstant(input[key], label));
  }

  return {
    id: input.id,
    localSend: parsed.get("localSend")!,
    remoteReceive: parsed.get("remoteReceive")!,
    remoteSend: parsed.get("remoteSend")!,
    localReceive: parsed.get("localReceive")!,
    fingerprint: [
      parsed.get("localSend")!.toString(),
      parsed.get("remoteReceive")!.toString(),
      parsed.get("remoteSend")!.toString(),
      parsed.get("localReceive")!.toString(),
    ].join("|"),
  };
}

/**
 * The two half-planes induced by a probe, in canonical order:
 *   index 0 — request/reply-arrival leg ("request")
 *   index 1 — reply leg ("reply")
 */
export function probeHalfPlanes(probe: Probe): HalfPlane[] {
  return [
    {
      //  rate * localSend + offset <= remoteReceive
      a: probe.localSend,
      b: Rational.ONE,
      c: probe.remoteReceive,
    },
    {
      // -rate * localReceive - offset <= -remoteSend
      a: probe.localReceive.neg(),
      b: Rational.ONE.neg(),
      c: probe.remoteSend.neg(),
    },
  ];
}

/**
 * Structural sanity check available without knowing the true offset.
 *
 * Within each clock the exchange must run forward: the local reply is received
 * no earlier than the request was sent, and the remote reply is sent no earlier
 * than the request was received. Cross-clock orderings (remoteReceive vs
 * localSend, and remoteSend vs localReceive) are NOT structural — a large
 * negative offset makes them perfectly legal — so they are left entirely to the
 * caller's offset bounds and the geometry.
 */
export function probeOrderViolation(probe: Probe): string | null {
  if (probe.localReceive.lt(probe.localSend)) {
    return "localReceive precedes localSend on the local clock";
  }
  if (probe.remoteSend.lt(probe.remoteReceive)) {
    return "remoteSend precedes remoteReceive on the remote clock";
  }
  return null;
}
