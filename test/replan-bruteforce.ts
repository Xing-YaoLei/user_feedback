/**
 * Exhaustive reference solver for recomputation rounds.
 *
 * Mirrors `bruteforce.ts` but applies the four-level replan objective:
 *
 *   1. largest total served,
 *   2. largest total retained previous share, where a route retains
 *      min(new flow, previous share) and withdrawn routes retain nothing,
 *   3. smallest total cost,
 *   4. lexicographically smallest share vector in (source id, cluster id)
 *      order, including zero coordinates for allowed edges.
 *
 * Only used by tests; deliberately slow and simple so it shares no logic with
 * the solver under test.
 */

import { toVector } from './bruteforce.ts';
import type { RefInput } from './bruteforce.ts';

export interface PreviousRef {
  source: string;
  cluster: string;
  requests: bigint;
}

export interface RefReplanInput extends RefInput {
  previousShares: PreviousRef[];
}

export interface RefReplanSolution {
  served: bigint;
  retained: bigint;
  cost: bigint;
  flows: bigint[];
  shareVector: { source: string; cluster: string; requests: bigint }[];
}

function lexLess(
  a: { source: string; cluster: string; requests: bigint }[],
  b: { source: string; cluster: string; requests: bigint }[],
): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.requests < b[i]!.requests) return true;
    if (a[i]!.requests > b[i]!.requests) return false;
  }
  return false;
}

/** Enumerates every integral flow and selects the replan optimum. */
export function bruteForceReplan(input: RefReplanInput): RefReplanSolution {
  const sourceIndexOf = new Map(input.sources.map((s, i) => [s.id, i]));
  const clusterIndexOf = new Map(input.clusters.map((c, i) => [c.id, i]));

  // Previous share per allowed edge, aligned with `input.edges`; withdrawn
  // previous routes name no current edge and therefore retain nothing.
  const oldPerEdge = input.edges.map((edge) => {
    const hit = input.previousShares.find(
      (share) => share.source === edge.source && share.cluster === edge.cluster,
    );
    return hit === undefined ? 0n : hit.requests;
  });

  const remainingDemand = input.sources.map((s) => s.demand);
  const remainingCapacity = input.clusters.map((c) => c.capacity);
  const flows: bigint[] = new Array(input.edges.length).fill(0n);
  let best: RefReplanSolution | null = null;

  const consider = (): void => {
    let served = 0n;
    let cost = 0n;
    let retained = 0n;
    for (let i = 0; i < input.edges.length; i++) {
      const flow = flows[i]!;
      served += flow;
      cost += flow * input.edges[i]!.cost;
      retained += flow < oldPerEdge[i]! ? flow : oldPerEdge[i]!;
    }
    const vector = toVector(input, flows);
    if (
      best === null ||
      served > best.served ||
      (served === best.served && retained > best.retained) ||
      (served === best.served && retained === best.retained && cost < best.cost) ||
      (served === best.served &&
        retained === best.retained &&
        cost === best.cost &&
        lexLess(vector, best.shareVector))
    ) {
      best = { served, retained, cost, flows: [...flows], shareVector: vector };
    }
  };

  const recurse = (edgeIndex: number): void => {
    if (edgeIndex === input.edges.length) {
      consider();
      return;
    }
    const edge = input.edges[edgeIndex]!;
    const si = sourceIndexOf.get(edge.source)!;
    const ci = clusterIndexOf.get(edge.cluster)!;
    const limit =
      remainingDemand[si]! < remainingCapacity[ci]!
        ? remainingDemand[si]!
        : remainingCapacity[ci]!;
    for (let amount = 0n; amount <= limit; amount++) {
      flows[edgeIndex] = amount;
      remainingDemand[si]! -= amount;
      remainingCapacity[ci]! -= amount;
      recurse(edgeIndex + 1);
      remainingDemand[si]! += amount;
      remainingCapacity[ci]! += amount;
      flows[edgeIndex] = 0n;
    }
  };

  recurse(0);
  if (best === null) throw new Error('reference must always find the zero flow');
  return best;
}
