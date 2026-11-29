import { digestUnion, sha256, stableStringify } from './digest.ts';
import type {
  FrozenManifest,
  NodeId,
  SealedEntry,
  ViewId,
} from './protocol.ts';

export class ManifestConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestConflictError';
  }
}

export interface UnionResult {
  readonly entries: readonly SealedEntry[];
  readonly digest: string;
}

/**
 * Compute the authoritative union of frozen manifests.
 *
 * Deterministic: every survivor and the manager run this over the same set of
 * manifests and must get byte-identical output, which is what lets them agree
 * on a single old-view ending.
 *
 * A sequence number bound to two different payload fingerprints is equivocation
 * and aborts the round (throws).
 */
export function computeUnion(
  view: ViewId,
  highWater: number,
  manifests: ReadonlyMap<NodeId, FrozenManifest>,
): UnionResult {
  const holders = new Map<number, Set<NodeId>>();
  const digests = new Map<number, string>();

  for (const [node, manifest] of manifests) {
    if (manifest.fromView !== view) {
      throw new ManifestConflictError(
        `manifest from "${node}" is for view "${manifest.fromView}", expected "${view}"`,
      );
    }
    if (manifest.node !== node) {
      throw new ManifestConflictError(
        `manifest keyed as "${node}" declares node "${manifest.node}"`,
      );
    }
    const held = new Set<number>();
    for (const entry of manifest.entries) {
      if (entry.view !== view) {
        throw new ManifestConflictError(
          `manifest from "${node}" contains an entry for view "${entry.view}"`,
        );
      }
      if (!Number.isInteger(entry.seq) || entry.seq < 1 || entry.seq > highWater) {
        throw new ManifestConflictError(
          `manifest from "${node}" contains out-of-range seq ${String(entry.seq)} (highWater ${highWater})`,
        );
      }
      const known = digests.get(entry.seq);
      if (known !== undefined && known !== entry.digest) {
        throw new ManifestConflictError(
          `seq ${entry.seq} in view "${view}" is bound to two payloads`,
        );
      }
      digests.set(entry.seq, entry.digest);
      held.add(entry.seq);
    }
    for (const seq of manifest.delivered) {
      if (!held.has(seq)) {
        throw new ManifestConflictError(
          `manifest from "${node}" claims delivery of seq ${seq} it does not hold`,
        );
      }
    }
    for (const seq of held) {
      let set = holders.get(seq);
      if (set === undefined) {
        set = new Set<NodeId>();
        holders.set(seq, set);
      }
      set.add(node);
    }
  }

  const entries: SealedEntry[] = [...holders.keys()]
    .sort((a, b) => a - b)
    .map((seq) => {
      const digest = digests.get(seq);
      if (digest === undefined) {
        // holders derives from digests, so this cannot happen.
        throw new ManifestConflictError(`missing digest for seq ${seq}`);
      }
      const holdersForSeq = [...(holders.get(seq) as Set<NodeId>)].sort();
      return Object.freeze({
        seq,
        digest,
        holders: Object.freeze(holdersForSeq),
      });
    });

  return Object.freeze({
    entries: Object.freeze(entries),
    digest: digestUnion(entries),
  });
}

/** Allocated sequence numbers that no survivor held when manifests froze. */
export function computeLost(
  highWater: number,
  entries: readonly SealedEntry[],
): readonly number[] {
  const held = new Set(entries.map((entry) => entry.seq));
  const lost: number[] = [];
  for (let seq = 1; seq <= highWater; seq += 1) {
    if (!held.has(seq)) lost.push(seq);
  }
  return Object.freeze(lost);
}

/** Highest sequence number in the union, or 0 for an empty union. */
export function unionPrefixSeq(entries: readonly SealedEntry[]): number {
  if (entries.length === 0) return 0;
  return entries[entries.length - 1].seq;
}

/**
 * Fingerprint of the *independent facts* a round establishes: the view, the
 * union of held rows and the lost set. Deliberately excludes the round number
 * so a retry of the same sealed view yields the same digest.
 */
export function sealDigest(
  view: ViewId,
  entries: readonly SealedEntry[],
  lost: readonly number[],
): string {
  return sha256(
    stableStringify({
      view,
      union: entries.map((entry) => [entry.seq, entry.digest]),
      lost,
    }),
  );
}
