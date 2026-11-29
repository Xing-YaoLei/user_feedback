/**
 * Durable journal support.
 *
 * The kernel appends one entry at each committed state transition. Entries are
 * appended synchronously before notification, so a crash can never leave a
 * notification that contradicts the journal. `recoverKernel` replays a journal
 * into a fresh kernel:
 *
 *  - messages that were never consumed are re-registered in their original
 *    order, so restored positions are preserved;
 *  - the last registered revision per rule id is re-registered unless it was
 *    revoked;
 *  - compositions that were reserved but never started are simply not replayed:
 *    they never ran, so their messages are free to rendezvous again;
 *  - compositions that started but never reported a terminal outcome are
 *    reported as unresolved and their messages are *not* re-offered, because
 *    they may have had side effects.
 */

import { RendezvousKernel } from "./kernel.ts";
import type {
  ChannelName,
  CompositionId,
  CorrelationKey,
  JournalEntry,
  KernelOptions,
  MessageId,
  MessageInput,
  RuleId,
  RuleSpec,
} from "./types.ts";

/**
 * In-memory journal sink, handy for tests and for feeding `recoverKernel`.
 * It never loses an entry unless explicitly trimmed.
 */
export class MemoryJournal {
  private entries: JournalEntry[] = [];

  readonly sink = (entry: JournalEntry): void => {
    this.entries.push(entry);
  };

  /** Trim the oldest entries, simulating an on-disk rotating log. */
  trimTo(maxEntries: number): void {
    if (this.entries.length <= maxEntries) return;
    this.entries = this.entries.slice(this.entries.length - maxEntries);
  }

  all(): readonly JournalEntry[] {
    return Object.freeze([...this.entries]);
  }

  clear(): void {
    this.entries = [];
  }
}

export interface RecoveryReport {
  readonly kernel: RendezvousKernel;
  /** Messages re-registered because they were never consumed. */
  readonly restoredMessages: readonly MessageInput[];
  /**
   * Rule revisions re-registered as active. `revision` is the new kernel's
   * numbering (it restarts at 1 in the recovered process); `journalRevision`
   * is the revision the crashed process had reached.
   */
  readonly activeRules: readonly {
    readonly id: RuleId;
    readonly revision: number;
    readonly journalRevision: number;
  }[];
  /** Reserved but never started: safe to rendezvous again, nothing to report. */
  readonly interruptedReservations: readonly CompositionId[];
  /**
   * Started without a terminal journal entry. Their messages are withheld from
   * the new kernel so no composition can silently redo them.
   */
  readonly unresolved: readonly UnresolvedComposition[];
}

export interface UnresolvedComposition {
  readonly compositionId: CompositionId;
  readonly ruleId: RuleId;
  readonly revision: number;
  readonly correlationKey: CorrelationKey;
  readonly memberIds: readonly MessageId[];
  /** Never auto-retried: the side effects are unknown. */
  readonly retried: false;
}

/**
 * Replay a journal into a new kernel. `options` supplies limits, adapter and
 * hooks exactly as for a normal kernel. The new kernel starts with its own
 * journal segment: pass a fresh sink if you want continued durability, so the
 * replayed entries are not appended twice.
 */
export function recoverKernel(
  journal: readonly JournalEntry[],
  options: KernelOptions,
): RecoveryReport {
  const messageInputs = new Map<MessageId, MessageInput & { readonly order: number }>();
  const consumed = new Set<MessageId>();
  const rules = new Map<RuleId, { spec: RuleSpec; revision: number }>();
  const activeRuleIds = new Set<RuleId>();
  const reserved = new Map<CompositionId, Extract<JournalEntry, { type: "reserved" }>>();
  const started = new Set<CompositionId>();
  const finished = new Set<CompositionId>();
  const unresolved = new Map<CompositionId, UnresolvedComposition>();
  const interruptedReservations: CompositionId[] = [];
  let order = 0;

  for (const entry of journal) {
    switch (entry.type) {
      case "message":
        messageInputs.set(entry.input.id, { ...entry.input, order: order++ });
        break;
      case "rule":
        rules.set(entry.id, {
          spec: { id: entry.id, requirements: entry.requirements },
          revision: entry.revision,
        });
        activeRuleIds.add(entry.id);
        break;
      case "rule-revoked":
        activeRuleIds.delete(entry.ruleId);
        break;
      case "reserved":
        reserved.set(entry.compositionId, entry);
        break;
      case "started":
        started.add(entry.compositionId);
        break;
      case "fulfilled":
      case "failed": {
        finished.add(entry.compositionId);
        const reservation = reserved.get(entry.compositionId);
        if (reservation) {
          for (const memberId of reservation.memberIds) consumed.add(memberId);
        }
        unresolved.delete(entry.compositionId);
        break;
      }
      case "returned": {
        finished.add(entry.compositionId);
        reserved.delete(entry.compositionId);
        break;
      }
    }
  }

  for (const [compositionId, reservation] of reserved) {
    if (finished.has(compositionId)) continue;
    if (started.has(compositionId)) {
      unresolved.set(compositionId, {
        compositionId,
        ruleId: reservation.ruleId,
        revision: reservation.revision,
        correlationKey: reservation.correlationKey,
        memberIds: reservation.memberIds,
        retried: false,
      });
    } else {
      interruptedReservations.push(compositionId);
    }
  }

  const withheld = new Set<MessageId>();
  for (const entry of unresolved.values()) {
    for (const memberId of entry.memberIds) withheld.add(memberId);
  }

  const kernel = new RendezvousKernel({ ...options, journal: undefined });
  const restoredMessages = [...messageInputs.values()]
    .filter((input) => !consumed.has(input.id) && !withheld.has(input.id))
    .sort((a, b) => a.order - b.order)
    .map((input) => ({
      id: input.id,
      correlationKey: input.correlationKey,
      channel: input.channel,
      payload: input.payload,
    }));

  if (restoredMessages.length > 0) kernel.addMessages(restoredMessages);

  const activeRules: { id: RuleId; revision: number; journalRevision: number }[] = [];
  for (const [id, rule] of rules) {
    if (!activeRuleIds.has(id)) continue;
    const registered = kernel.registerRule(rule.spec);
    activeRules.push({
      id,
      revision: registered.rule.revision,
      journalRevision: rule.revision,
    });
  }

  return Object.freeze({
    kernel,
    restoredMessages: Object.freeze(restoredMessages),
    activeRules: Object.freeze(activeRules),
    interruptedReservations: Object.freeze(interruptedReservations),
    unresolved: Object.freeze([...unresolved.values()]),
  });
}

/** Convenience: describe a message input for journaling without mutation. */
export function toJournalMessage(message: {
  id: MessageId;
  correlationKey: CorrelationKey;
  channel: ChannelName;
  payload: unknown;
}): MessageInput {
  return {
    id: message.id,
    correlationKey: message.correlationKey,
    channel: message.channel,
    payload: message.payload,
  };
}
