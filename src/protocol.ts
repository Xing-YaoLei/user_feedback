/**
 * Wire-level protocol types for the view-switch / backfill module.
 *
 * Invariants encoded here:
 *  - A view has a trusted, monotonically increasing name supplied by the
 *    management adapter; only the manager may advance it.
 *  - Every view owns an independent sequence-number allocator. A sequence
 *    number binds exactly one payload fingerprint, forever, within that view.
 *  - Survivors retain both *delivered* and *staged* (received but not yet
 *    delivered) payloads for the view they are leaving, so a switch can
 *    backfill whatever peers are missing.
 */

export type NodeId = string;
export type ViewId = string;

/** Transport address of the trusted management adapter. */
export const MANAGER_ID: NodeId = '__trusted_manager__';

/** Application payload. `tag`/`body` are opaque to this module. */
export interface Payload {
  readonly tag: string;
  readonly body: unknown;
}

/** A message allocated inside a specific view. */
export interface ViewMessage {
  readonly kind: 'view-message';
  readonly view: ViewId;
  /** Sequence number from that view's dedicated allocator (1-based). */
  readonly seq: number;
  readonly sender: NodeId;
  readonly payload: Payload;
}

/**
 * Port a survivor node uses to reach the trusted management adapter.
 *
 * The adapter owns membership and the per-view allocators. Survivors never
 * invent sequence numbers themselves.
 */
export interface ManagementAdapter {
  /** Allocate the next sequence number in `view` and build the message. */
  publish(sender: NodeId, view: ViewId, payload: Payload): ViewMessage;
  /** Members of `view` (the view's configured membership). */
  membersOf(view: ViewId): readonly NodeId[];
  /** Payload fingerprint bound to (view, seq), if any. */
  bindingFor(view: ViewId, seq: number): string | undefined;
}

/** One frozen inventory row: what a survivor held for a view. */
export interface InventoryEntry {
  readonly view: ViewId;
  readonly seq: number;
  /** Fingerprint of the payload bound to (view, seq). Detects equivocation. */
  readonly digest: string;
}

/** The frozen manifest one survivor contributes to a switch round. */
export interface FrozenManifest {
  readonly node: NodeId;
  readonly fromView: ViewId;
  readonly round: number;
  /** All entries (delivered + staged) this node held when it froze. */
  readonly entries: readonly InventoryEntry[];
  /** Sequence numbers already handed to the application. */
  readonly delivered: readonly number[];
}

/** Trusted manager asks survivors to switch away from `fromView`. */
export interface ViewSwitchRequest {
  readonly kind: 'switch-request';
  readonly round: number;
  readonly fromView: ViewId;
  readonly newView: ViewId;
  /** Survivors only. Removed nodes are not listed and are never contacted. */
  readonly survivors: readonly NodeId[];
  /** Old-view members that are no longer survivors (informational). */
  readonly removed: readonly NodeId[];
  /** Highest sequence number the old allocator handed out before the freeze. */
  readonly highWater: number;
}

/** A survivor's frozen manifest, exchanged directly between survivors. */
export interface ManifestMessage {
  readonly kind: 'manifest';
  readonly round: number;
  readonly view: ViewId;
  readonly manifest: FrozenManifest;
}

/** A request for specific missing payloads in the old view. */
export interface BackfillRequestMessage {
  readonly kind: 'backfill-request';
  readonly round: number;
  readonly view: ViewId;
  readonly requester: NodeId;
  readonly seqs: readonly number[];
}

/** A response carrying requested payloads. */
export interface BackfillResponseMessage {
  readonly kind: 'backfill-response';
  readonly round: number;
  readonly view: ViewId;
  readonly responder: NodeId;
  readonly payloads: readonly ViewMessage[];
}

/**
 * A survivor's manifest row as seen by the trusted manager: which survivors
 * held the sequence number when manifests froze.
 */
export interface SealedEntry {
  readonly seq: number;
  readonly digest: string;
  readonly holders: readonly NodeId[];
}

/**
 * Authoritative union of all frozen manifests, broadcast by the manager after
 * every survivor's manifest has arrived. Survivors validate it against their
 * own frozen inventory and the peer manifests they exchanged, then backfill.
 */
export interface SealedSetMessage {
  readonly kind: 'sealed-set';
  readonly round: number;
  readonly view: ViewId;
  readonly highWater: number;
  /** Sorted, deduplicated union of sequence numbers held by survivors. */
  readonly union: readonly SealedEntry[];
  /** Allocated sequence numbers no survivor held when manifests froze. */
  readonly lost: readonly number[];
  /** Fingerprint over `(view, union, lost)`; stable across retries. */
  readonly digest: string;
}

/** A survivor confirms it delivered exactly the sealed union. */
export interface SealAckMessage {
  readonly kind: 'seal-ack';
  readonly round: number;
  readonly view: ViewId;
  readonly node: NodeId;
  /** Highest sequence number in the sealed union, or 0 for an empty union. */
  readonly prefixSeq: number;
  /** Fingerprint over the ordered delivered union rows. */
  readonly tailDigest: string;
  /** Fingerprint over the union of frozen manifests. */
  readonly unionDigest: string;
  /** Number of old-view messages this node has delivered in total. */
  readonly deliveredCount: number;
}

/** Trusted manager's authorization to open the new view. */
export interface OpenViewMessage {
  readonly kind: 'open-view';
  readonly round: number;
  readonly fromView: ViewId;
  readonly newView: ViewId;
  readonly sealedDigest: string;
  /** The manager-visible set of survivors that acknowledged. */
  readonly survivors: readonly NodeId[];
}

/** Trusted manager cancels a round; confirmed facts remain for a retry. */
export interface RoundAbortMessage {
  readonly kind: 'round-abort';
  readonly round: number;
  readonly view: ViewId;
  readonly reason: string;
}

/** A survivor reports a round it cannot complete. */
export interface RoundFailedMessage {
  readonly kind: 'round-failed';
  readonly round: number;
  readonly view: ViewId;
  readonly node: NodeId;
  readonly reason: string;
}

export type ControlMessage =
  | ViewSwitchRequest
  | ManifestMessage
  | BackfillRequestMessage
  | BackfillResponseMessage
  | SealedSetMessage
  | SealAckMessage
  | OpenViewMessage
  | RoundAbortMessage
  | RoundFailedMessage;

/** The sealed old-view result every survivor agreed on before opening. */
export interface SealedViewResult {
  readonly view: ViewId;
  readonly round: number;
  /** Sorted, deduplicated sequence numbers every survivor delivered. */
  readonly deliveredSeqs: readonly number[];
  /** Allocated sequence numbers nobody held at freeze time. */
  readonly lostSeqs: readonly number[];
  /** Fingerprint over the ordered sealed payloads. */
  readonly digest: string;
}

/** Freeze a manifest into an immutable, canonically ordered value. */
export function freezeManifest(manifest: FrozenManifest): FrozenManifest {
  const entries = [...manifest.entries].sort(
    (a, b) => a.seq - b.seq || a.digest.localeCompare(b.digest),
  );
  const delivered = [...new Set(manifest.delivered)].sort((a, b) => a - b);
  return Object.freeze({
    node: manifest.node,
    fromView: manifest.fromView,
    round: manifest.round,
    entries: Object.freeze(
      entries.map((e) =>
        Object.freeze({ view: e.view, seq: e.seq, digest: e.digest }),
      ),
    ),
    delivered: Object.freeze(delivered),
  });
}

const CONTROL_KINDS = new Set<string>([
  'switch-request',
  'manifest',
  'backfill-request',
  'backfill-response',
  'sealed-set',
  'seal-ack',
  'open-view',
  'round-abort',
  'round-failed',
]);

export function isControlMessage(message: unknown): message is ControlMessage {
  if (typeof message !== 'object' || message === null) return false;
  const kind = (message as { kind?: unknown }).kind;
  return typeof kind === 'string' && CONTROL_KINDS.has(kind);
}

export function isViewMessage(message: unknown): message is ViewMessage {
  if (typeof message !== 'object' || message === null) return false;
  return (message as { kind?: unknown }).kind === 'view-message';
}

/** Compare two membership lists as sets. */
export function sameMemberSet(
  a: readonly NodeId[],
  b: readonly NodeId[],
): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  if (set.size !== a.length) return false;
  return b.every((id) => set.has(id));
}
