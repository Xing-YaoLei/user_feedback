/**
 * Input validation and normalization.
 *
 * Nothing downstream re-checks input shape, so this module rejects every
 * malformed world with a precise, actionable error message and returns a
 * frozen, lookup-oriented view that the search code can trust.
 */

import type { DomainName, QuorumPolicy, ReplicaId, SearchBudget, WorldSpec } from "./types.ts";

export interface NormalizedWorld {
  readonly replicas: ReplicaId[];
  readonly domainOf: ReadonlyMap<ReplicaId, DomainName>;
  readonly replicasOfDomain: ReadonlyMap<DomainName, ReplicaId[]>;
  readonly domains: DomainName[];
  readonly readWeight: ReadonlyMap<ReplicaId, number>;
  readonly writeWeight: ReadonlyMap<ReplicaId, number>;
  readonly readPolicy: QuorumPolicy;
  readonly writePolicy: QuorumPolicy;
  readonly maxDomains: number;
  readonly maxOtherReplicas: number;
  readonly readTotalWeight: number;
  readonly writeTotalWeight: number;
}

export class PolicyModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyModelError";
  }
}

const REPLICA_ID_RE = /^[^\s]+$/;

function fail(message: string): never {
  throw new PolicyModelError(`Invalid world: ${message}`);
}

function describe(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Object.is(value, -0) ? "-0" : String(value);
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return "array";
  if (typeof value === "bigint") return `${value}n`;
  return typeof value;
}

function assertPlainRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`${label} must be a plain object, got ${describe(value)}`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    const name = proto && typeof proto === "object" && "constructor" in proto ? String((proto as { constructor: { name?: unknown } }).constructor.name) : "custom";
    fail(`${label} must be a plain object (got a ${name} instance)`);
  }
}

function checkKeys(raw: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(raw)) {
    if (!allowedSet.has(key)) fail(`${label} has unknown field ${JSON.stringify(key)}`);
  }
}

function checkNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    fail(`${label} must be a finite integer, got ${describe(value)}`);
  }
  if (value < 0) fail(`${label} must be non-negative, got ${value}`);
  return value;
}

function normalizePolicy(raw: unknown, label: string): QuorumPolicy {
  assertPlainRecord(raw, label);
  checkKeys(raw, ["minWeight", "minDomains"], label);
  return Object.freeze({
    minWeight: checkNonNegativeInteger(raw.minWeight, `${label}.minWeight`),
    minDomains: checkNonNegativeInteger(raw.minDomains, `${label}.minDomains`),
  });
}

function normalizeWeights(
  raw: unknown,
  replicas: readonly ReplicaId[],
  label: string,
): ReadonlyMap<ReplicaId, number> {
  assertPlainRecord(raw, label);
  const replicaSet = new Set(replicas);
  for (const key of Object.keys(raw)) {
    if (!replicaSet.has(key)) {
      fail(`${label} has entry ${JSON.stringify(key)} that is not in the replica list`);
    }
  }
  const weights = new Map<ReplicaId, number>();
  for (const replica of replicas) {
    if (!Object.hasOwn(raw, replica)) {
      fail(`${label} is missing an entry for replica ${JSON.stringify(replica)}`);
    }
    weights.set(replica, checkNonNegativeInteger(raw[replica], `${label}[${JSON.stringify(replica)}]`));
  }
  return weights;
}

/**
 * Validates and normalizes a world spec. Throws {@link PolicyModelError} on
 * malformed input. The returned view is frozen; do not mutate its maps.
 */
export function normalizeWorld(spec: WorldSpec): NormalizedWorld {
  assertPlainRecord(spec, "world");
  checkKeys(
    spec,
    ["replicas", "faultDomains", "readWeights", "writeWeights", "readPolicy", "writePolicy", "faultBudget"],
    "world",
  );

  if (!Array.isArray(spec.replicas)) fail("replicas must be an array of replica ids");
  if (spec.replicas.length === 0) fail("replicas must contain at least one replica");

  const replicas: ReplicaId[] = [];
  const replicaSeen = new Set<string>();
  for (let i = 0; i < spec.replicas.length; i += 1) {
    const replica: unknown = spec.replicas[i];
    if (typeof replica !== "string") fail(`replicas[${i}] must be a string, got ${describe(replica)}`);
    if (replica.trim() === "") fail(`replicas[${i}] must be a non-empty id`);
    if (!REPLICA_ID_RE.test(replica)) {
      fail(`replicas[${i}] ${JSON.stringify(replica)} must not contain whitespace`);
    }
    if (replicaSeen.has(replica)) fail(`replicas[${i}] duplicates replica id ${JSON.stringify(replica)}`);
    replicaSeen.add(replica);
    replicas.push(replica);
  }

  assertPlainRecord(spec.faultDomains, "faultDomains");
  for (const replica of replicas) {
    if (!Object.hasOwn(spec.faultDomains, replica)) {
      fail(`faultDomains is missing an entry for replica ${JSON.stringify(replica)}`);
    }
  }
  for (const key of Object.keys(spec.faultDomains)) {
    if (!replicaSeen.has(key)) {
      fail(`faultDomains has entry ${JSON.stringify(key)} that is not in the replica list`);
    }
  }

  const domainOf = new Map<ReplicaId, DomainName>();
  const replicasOfDomain = new Map<DomainName, ReplicaId[]>();
  for (const replica of replicas) {
    const rawDomain: unknown = spec.faultDomains[replica];
    if (typeof rawDomain !== "string") {
      fail(`faultDomains[${JSON.stringify(replica)}] must be a string domain name, got ${describe(rawDomain)}`);
    }
    if (rawDomain.trim() === "") fail(`faultDomains[${JSON.stringify(replica)}] must be a non-empty domain name`);
    if (rawDomain !== rawDomain.trim()) {
      fail(`faultDomains[${JSON.stringify(replica)}] must not have leading or trailing whitespace`);
    }
    domainOf.set(replica, rawDomain);
    let members = replicasOfDomain.get(rawDomain);
    if (members === undefined) {
      members = [];
      replicasOfDomain.set(rawDomain, members);
    }
    members.push(replica);
  }

  const readWeight = normalizeWeights(spec.readWeights, replicas, "readWeights");
  const writeWeight = normalizeWeights(spec.writeWeights, replicas, "writeWeights");
  const readPolicy = normalizePolicy(spec.readPolicy, "readPolicy");
  const writePolicy = normalizePolicy(spec.writePolicy, "writePolicy");

  assertPlainRecord(spec.faultBudget, "faultBudget");
  checkKeys(spec.faultBudget, ["maxDomains", "maxOtherReplicas"], "faultBudget");
  const maxDomains = checkNonNegativeInteger(spec.faultBudget.maxDomains, "faultBudget.maxDomains");
  const maxOtherReplicas = checkNonNegativeInteger(
    spec.faultBudget.maxOtherReplicas,
    "faultBudget.maxOtherReplicas",
  );

  let readTotalWeight = 0;
  let writeTotalWeight = 0;
  for (const replica of replicas) {
    readTotalWeight += readWeight.get(replica)!;
    writeTotalWeight += writeWeight.get(replica)!;
  }

  // Deterministic, id-sorted domain and member order keeps every downstream
  // enumeration stable for a given world, independent of key insertion order.
  const sortedReplicas = [...replicas].sort(compareStrings);
  const sortedDomains = [...replicasOfDomain.keys()].sort(compareStrings);
  const sortedMembers = new Map<DomainName, ReplicaId[]>();
  for (const domain of sortedDomains) {
    sortedMembers.set(domain, [...replicasOfDomain.get(domain)!].sort(compareStrings));
  }

  return Object.freeze({
    replicas: Object.freeze(sortedReplicas),
    domainOf,
    replicasOfDomain: sortedMembers,
    domains: Object.freeze(sortedDomains),
    readWeight,
    writeWeight,
    readPolicy,
    writePolicy,
    maxDomains,
    maxOtherReplicas,
    readTotalWeight,
    writeTotalWeight,
  });
}

export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Merges caller-supplied budget options with defaults (0 = unlimited). */
export function resolveBudget(raw: unknown): SearchBudget {
  if (raw === undefined) return Object.freeze({ maxFailureSets: 0, maxCandidateChecks: 0 });
  assertPlainRecord(raw, "options.budget");
  checkKeys(raw, ["maxFailureSets", "maxCandidateChecks"], "options.budget");
  return Object.freeze({
    maxFailureSets:
      raw.maxFailureSets === undefined
        ? 0
        : checkNonNegativeInteger(raw.maxFailureSets, "options.budget.maxFailureSets"),
    maxCandidateChecks:
      raw.maxCandidateChecks === undefined
        ? 0
        : checkNonNegativeInteger(raw.maxCandidateChecks, "options.budget.maxCandidateChecks"),
  });
}
