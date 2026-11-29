/**
 * World-spec factories used by the tests. All synthetic; no external services.
 */

import type { QuorumPolicy, WorldSpec, StrategySwitchSpec } from "../src/types.ts";

export interface ReplicaGroup {
  readonly domain: string;
  readonly count: number;
  readonly readWeight?: number;
  readonly writeWeight?: number;
}

export interface BuildOptions {
  readonly replicas: ReplicaGroup[];
  readonly readPolicy: QuorumPolicy;
  readonly writePolicy: QuorumPolicy;
  readonly maxDomains: number;
  readonly maxOtherReplicas: number;
  /** Optional per-replica weight override, keyed by generated replica id. */
  readonly readWeightOverride?: Record<string, number>;
  readonly writeWeightOverride?: Record<string, number>;
}

/**
 * Builds a world of numbered replicas grouped by fault domain, e.g. domain
 * "A" with count 3 yields replicas "A0", "A1", "A2".
 */
export function buildWorld(options: BuildOptions): WorldSpec {
  const replicas: string[] = [];
  const faultDomains: Record<string, string> = {};
  const readWeights: Record<string, number> = {};
  const writeWeights: Record<string, number> = {};

  for (const group of options.replicas) {
    for (let i = 0; i < group.count; i += 1) {
      const id = `${group.domain}${i}`;
      replicas.push(id);
      faultDomains[id] = group.domain;
      readWeights[id] = group.readWeight ?? 1;
      writeWeights[id] = group.writeWeight ?? 1;
    }
  }
  for (const [id, value] of Object.entries(options.readWeightOverride ?? {})) {
    if (!replicas.includes(id)) throw new Error(`readWeightOverride names unknown replica ${id}`);
    readWeights[id] = value;
  }
  for (const [id, value] of Object.entries(options.writeWeightOverride ?? {})) {
    if (!replicas.includes(id)) throw new Error(`writeWeightOverride names unknown replica ${id}`);
    writeWeights[id] = value;
  }

  return {
    replicas,
    faultDomains,
    readWeights,
    writeWeights,
    readPolicy: options.readPolicy,
    writePolicy: options.writePolicy,
    faultBudget: { maxDomains: options.maxDomains, maxOtherReplicas: options.maxOtherReplicas },
  };
}

/**
 * Deterministic PRNG (mulberry32) so randomized differential tests are
 * reproducible and failures are directly re-runnable from the printed seed.
 */
export function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface RandomWorldConstraints {
  readonly maxReplicas: number;
  readonly maxDomains: number;
  readonly maxWeight: number;
  readonly maxThreshold: number;
}

/** Generates a small random world suitable for the exponential oracle. */
export function randomWorld(rng: () => number, constraints: RandomWorldConstraints): WorldSpec {
  const replicaCount = 1 + Math.floor(rng() * constraints.maxReplicas);
  const domainCount = 1 + Math.floor(rng() * Math.min(constraints.maxDomains, replicaCount));
  const domainNames = Array.from({ length: domainCount }, (_, i) => `d${i}`);

  const replicas: string[] = [];
  const faultDomains: Record<string, string> = {};
  const readWeights: Record<string, number> = {};
  const writeWeights: Record<string, number> = {};
  for (let i = 0; i < replicaCount; i += 1) {
    const id = `r${i}`;
    replicas.push(id);
    faultDomains[id] = domainNames[Math.floor(rng() * domainCount)];
    readWeights[id] = Math.floor(rng() * (constraints.maxWeight + 1));
    writeWeights[id] = Math.floor(rng() * (constraints.maxWeight + 1));
  }
  const maxDomains = Math.floor(rng() * (constraints.maxDomains + 1));
  const maxOtherReplicas = Math.floor(rng() * (replicaCount + 1));

  return {
    replicas,
    faultDomains,
    readWeights,
    writeWeights,
    readPolicy: {
      minWeight: Math.floor(rng() * (constraints.maxThreshold + 1)),
      minDomains: Math.floor(rng() * (domainCount + 1)),
    },
    writePolicy: {
      minWeight: Math.floor(rng() * (constraints.maxThreshold + 1)),
      minDomains: Math.floor(rng() * (domainCount + 1)),
    },
    faultBudget: { maxDomains, maxOtherReplicas },
  };
}

/** One generation's weights and thresholds, independently drawn. */
function randomStrategy(
  rng: () => number,
  replicas: readonly string[],
  constraints: RandomWorldConstraints,
  domainCount: number,
): StrategySwitchSpec["oldStrategy"] {
  const readWeights: Record<string, number> = {};
  const writeWeights: Record<string, number> = {};
  for (const id of replicas) {
    readWeights[id] = Math.floor(rng() * (constraints.maxWeight + 1));
    writeWeights[id] = Math.floor(rng() * (constraints.maxWeight + 1));
  }
  return {
    readWeights,
    writeWeights,
    readPolicy: {
      minWeight: Math.floor(rng() * (constraints.maxThreshold + 1)),
      minDomains: Math.floor(rng() * (domainCount + 1)),
    },
    writePolicy: {
      minWeight: Math.floor(rng() * (constraints.maxThreshold + 1)),
      minDomains: Math.floor(rng() * (domainCount + 1)),
    },
  };
}

/**
 * Generates a small random strategy-switch spec: shared replicas, fault
 * domains and fault budget, with two independently drawn generations.
 */
export function randomSwitchWorld(
  rng: () => number,
  constraints: RandomWorldConstraints,
): StrategySwitchSpec {
  const replicaCount = 1 + Math.floor(rng() * constraints.maxReplicas);
  const domainCount = 1 + Math.floor(rng() * Math.min(constraints.maxDomains, replicaCount));
  const domainNames = Array.from({ length: domainCount }, (_, i) => `d${i}`);

  const replicas: string[] = [];
  const faultDomains: Record<string, string> = {};
  for (let i = 0; i < replicaCount; i += 1) {
    const id = `r${i}`;
    replicas.push(id);
    faultDomains[id] = domainNames[Math.floor(rng() * domainCount)];
  }
  const maxDomains = Math.floor(rng() * (constraints.maxDomains + 1));
  const maxOtherReplicas = Math.floor(rng() * (replicaCount + 1));

  return {
    replicas,
    faultDomains,
    faultBudget: { maxDomains, maxOtherReplicas },
    oldStrategy: randomStrategy(rng, replicas, constraints, domainCount),
    newStrategy: randomStrategy(rng, replicas, constraints, domainCount),
  };
}
