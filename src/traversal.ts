/**
 * Normal-binding traversal.
 *
 * A publish starts at one exchange. Every outgoing binding whose key matches
 * is followed; exchange destinations are traversed transitively (this is how
 * a publish can "arrive at the same queue along several switch branches").
 * The traversal records, per reachable queue, the shortest binding-id path.
 * Ties in length are resolved by comparing the id sequences lexicographically.
 *
 * Exchange-to-exchange bindings may **rewrite the routing key** for the next
 * hop: the edge is matched with the key the message arrives with, and only
 * after it matches is the binding's literal `destinationKey` substituted for
 * the destination exchange (see `ResolvedBinding.destinationKey`). Bindings
 * without a rewrite pass the arriving key through unchanged.
 *
 * Because two arrivals at the same exchange can carry different keys — and a
 * different key can select a different set of outgoing bindings — the walk is
 * stateful per **`(exchange, key)`** pair, not per exchange. Revisiting an
 * exchange with a *new* key is therefore allowed (that is how a back edge can
 * turn `raw` into `ready` and let the second visit reach a queue), while
 * revisiting the *same* `(exchange, key)` pair terminates the walk.
 *
 * The traversal is deliberately *alternate-blind*: it never consults the
 * alternate exchange of a downstream exchange. Only the top-level route()
 * loop may follow an alternate, and only when this entire normal result is
 * empty.
 *
 * Complexity: the walk is breadth-first in binding hops. Each `(exchange, key)`
 * state is expanded at most once. The only keys that can ever arise are the
 * publish key plus the literal rewrite keys stored on bindings, so the state
 * space is bounded by `exchanges × (rewrite keys + 1)`; with no rewrites it is
 * exactly the exchange count. Normal cycles therefore terminate, and
 * criss-crossing bindings cannot expand into an exponential number of paths:
 * total binding evaluations are bounded by `states × bindings per state`.
 */

import { topicMatches } from './matching.ts';
import { compareBindingPaths } from './topology.ts';
import { RouterError } from './types.ts';
import type { ExchangeKind, ParsedKey, ResolvedBinding, Topology } from './types.ts';

export interface TraversalStats {
  /**
   * `(exchange, key)` states expanded; each at most once. With no key
   * rewrites this is `<= exchange count`.
   */
  readonly exchangesExpanded: number;
  /** Matching-key binding evaluations; bounded by states × outgoing edges. */
  readonly bindingsEvaluated: number;
}

export interface NormalTraversal {
  /** Reachable queues with their shortest binding path, keyed by queue name. */
  readonly queues: Map<string, readonly string[]>;
  readonly stats: TraversalStats;
}

/** Keep the shorter path, breaking equal lengths by binding-id sequence. */
function keepBest(map: Map<string, readonly string[]>, key: string, path: readonly string[]): void {
  const current = map.get(key);
  if (current === undefined || compareBindingPaths(path, current) < 0) {
    map.set(key, path);
  }
}

/** Does this binding fire for the given routing key? */
export function bindingMatches(
  binding: ResolvedBinding,
  kind: ExchangeKind,
  key: ParsedKey,
): boolean {
  if (kind === 'fanout') return true;
  if (kind === 'direct') return binding.routingKey === key.raw;
  if (kind === 'topic') {
    // Patterns are parsed during compileTopology; a missing pattern on a topic
    // exchange cannot happen for a valid snapshot, but treat it as no-match.
    return binding.pattern !== undefined && topicMatches(binding.pattern, key);
  }
  return false;
}

/** One frontier entry: arriving at `exchange` with `key`, via `path`. */
interface FrontierEntry {
  readonly exchange: string;
  readonly key: ParsedKey;
  readonly path: readonly string[];
}

/**
 * Best path per arrival state within one depth. Outer key: exchange name;
 * inner key: the arriving key's raw string (keys are independent states).
 */
type StateCandidates = Map<string, Map<string, FrontierEntry>>;

function keepBestState(candidates: StateCandidates, entry: FrontierEntry): void {
  let byKey = candidates.get(entry.exchange);
  if (!byKey) {
    byKey = new Map();
    candidates.set(entry.exchange, byKey);
  }
  const current = byKey.get(entry.key.raw);
  if (current === undefined || compareBindingPaths(entry.path, current.path) < 0) {
    byKey.set(entry.key.raw, entry);
  }
}

/**
 * Traverse normal bindings from `entry` and collect reachable queues.
 *
 * Does not follow alternate exchanges at all, including the entry's own.
 * Throws if `entry` is not an exchange in the snapshot.
 */
export function traverseNormal(
  topology: Topology,
  entry: string,
  key: ParsedKey,
): NormalTraversal {
  if (!topology.exchanges.has(entry)) {
    throw new RouterError('UNKNOWN_EXCHANGE', `exchange "${entry}" is not in the topology`);
  }

  const queues = new Map<string, readonly string[]>();
  // Arrival states already expanded or queued for expansion: exchange -> keys.
  const reachedStates = new Map<string, Set<string>>();
  const markReached = (exchange: string, rawKey: string): void => {
    let keys = reachedStates.get(exchange);
    if (!keys) {
      keys = new Set();
      reachedStates.set(exchange, keys);
    }
    keys.add(rawKey);
  };
  const isReached = (exchange: string, rawKey: string): boolean =>
    reachedStates.get(exchange)?.has(rawKey) ?? false;
  markReached(entry, key.raw);

  // Frontier: the (exchange, key) states to expand at this depth.
  let frontier: FrontierEntry[] = [{ exchange: entry, key, path: Object.freeze([]) }];
  let exchangesExpanded = 0;
  let bindingsEvaluated = 0;

  while (frontier.length > 0) {
    // Queues discovered at this depth. Keep one best path per queue.
    const queueCandidates = new Map<string, readonly string[]>();
    // Exchange states discovered at this depth, before dropping reached ones.
    const exchangeCandidates: StateCandidates = new Map();

    for (const { exchange: exchangeName, key: arrivingKey, path: basePath } of frontier) {
      const source = topology.exchanges.get(exchangeName);
      if (!source) continue;
      exchangesExpanded++;
      const outgoing = topology.bindingsBySource.get(exchangeName);
      if (!outgoing) continue;
      for (const binding of outgoing) {
        bindingsEvaluated++;
        // The edge is matched against the key the message arrived with ...
        if (!bindingMatches(binding, source.kind, arrivingKey)) continue;
        const path = Object.freeze([...basePath, binding.id]);
        if (binding.destinationKind === 'queue') {
          keepBest(queueCandidates, binding.destination, path);
        } else {
          // ... and only then is the key (possibly) rewritten for the next hop.
          const nextKey = binding.destinationKey ?? arrivingKey;
          keepBestState(exchangeCandidates, { exchange: binding.destination, key: nextKey, path });
        }
      }
    }

    // A queue first reached at depth d cannot be improved deeper: path lengths
    // only grow with depth. Intra-depth ties are already resolved by keepBest.
    for (const [queueName, path] of queueCandidates) {
      if (!queues.has(queueName)) queues.set(queueName, path);
    }

    // Advance to not-yet-reached (exchange, key) states. Marking them reached
    // here is what makes normal cycles — including a rewritten key circling
    // back to an exchange it already reached with that key — terminate.
    const next: FrontierEntry[] = [];
    for (const byKey of exchangeCandidates.values()) {
      for (const candidate of byKey.values()) {
        if (isReached(candidate.exchange, candidate.key.raw)) continue;
        markReached(candidate.exchange, candidate.key.raw);
        next.push(candidate);
      }
    }
    frontier = next;
  }

  return { queues, stats: { exchangesExpanded, bindingsEvaluated } };
}
