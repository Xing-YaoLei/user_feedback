/**
 * A convenience "cluster" that wires one trusted manager and a set of
 * survivors onto a single deterministic in-memory transport.
 *
 * This is the entry point most callers want: it is the running, callable
 * simulation of the view-switch module. Production callers replace the
 * transport with their own (`Transport` is a tiny interface) and keep the
 * `Survivor` / `TrustedManager` classes.
 */
import { TrustedManager } from './manager.ts';
import type { ViewSpec } from './manager.ts';
import { Survivor } from './survivor.ts';
import type { DeliveredRecord } from './survivor.ts';
import type { Payload } from './protocol.ts';
import { InMemoryTransport } from './transport.ts';

export interface ClusterOptions {
  readonly views: readonly ViewSpec[];
  /** View a node starts in; defaults to the first configured view. */
  readonly startView?: string;
}

export interface Cluster {
  readonly transport: InMemoryTransport;
  readonly manager: TrustedManager;
  readonly nodes: Map<string, Survivor>;
  /** What the *application* observed, per node, in delivery order. */
  readonly delivered: Map<string, DeliveredRecord[]>;
  /** Publish on behalf of `node`; returns the allocated sequence number. */
  publish(node: string, body: unknown, tag?: string): number;
  /** Deliver every queued message. */
  drain(): void;
  node(id: string): Survivor;
  /** Crash `node`, then restore it from its snapshot onto a fresh instance. */
  crashAndRestore(id: string): Survivor;
}

/**
 * Build a cluster. One survivor is created for every member of every
 * configured view, all starting in `startView` (the first view by default), so
 * membership changes are visible to the shared transport from the outset.
 */
export function createCluster(options: ClusterOptions): Cluster {
  const transport = new InMemoryTransport();
  const manager = new TrustedManager({ transport, views: options.views });
  const startView = options.startView ?? options.views[0].view;
  const nodes = new Map<string, Survivor>();
  const delivered = new Map<string, DeliveredRecord[]>();

  const allMembers = new Set<string>();
  for (const spec of options.views) {
    for (const member of spec.members) allMembers.add(member);
  }
  for (const member of allMembers) {
    const log: DeliveredRecord[] = [];
    delivered.set(member, log);
    nodes.set(
      member,
      new Survivor({
        id: member,
        view: startView,
        transport,
        adapter: manager,
        onDeliver: (record) => log.push(record),
      }),
    );
  }

  return {
    transport,
    manager,
    nodes,
    delivered,
    publish(node, body, tag = 'op') {
      const payload: Payload = { tag, body };
      return nodes.get(node)!.publish(payload).seq;
    },
    drain() {
      transport.drain();
    },
    node(id) {
      const found = nodes.get(id);
      if (found === undefined) throw new Error(`no node "${id}"`);
      return found;
    },
    crashAndRestore(id) {
      const existing = nodes.get(id);
      if (existing === undefined) throw new Error(`no node "${id}"`);
      const snapshot = existing.snapshot();
      existing.detach();
      const log = delivered.get(id)!;
      const restored = Survivor.restore(
        {
          id,
          view: snapshot.view,
          transport,
          adapter: manager,
          onDeliver: (record) => log.push(record),
        },
        snapshot,
      );
      nodes.set(id, restored);
      return restored;
    },
  };
}
