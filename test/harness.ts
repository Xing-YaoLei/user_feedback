/**
 * Re-export the public cluster/sim helpers so tests import from one place.
 * The implementation lives in `src/` because these are part of the shipped,
 * callable API, not test-only scaffolding.
 */
export { createCluster } from '../src/cluster.ts';
export type { Cluster, ClusterOptions } from '../src/cluster.ts';
export { installDropRules } from '../src/sim.ts';
export type { DropRule, DropLog } from '../src/sim.ts';
