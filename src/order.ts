import type { ChannelName, Message, MessageId } from "./types.js";

export function byNumber(a: number, b: number): number {
  return a - b;
}

export function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Canonical channel order for every emitted record. */
export function sortChannels(channels: Iterable<ChannelName>): ChannelName[] {
  return [...channels].sort(byString);
}

/**
 * Insert a message into a seq-ordered array without ever disturbing the
 * relative order of existing entries. Restored messages carry their original
 * seq, so they land exactly where they registered - a newly registered message
 * with a larger seq can never jump ahead of a restored one.
 */
export function insertBySeq<T extends { seq: number }>(list: T[], value: T): void {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]!.seq <= value.seq) lo = mid + 1;
    else hi = mid;
  }
  list.splice(lo, 0, value);
}

export function compareMessageIds(a: readonly MessageId[], b: readonly MessageId[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const cmp = byString(a[i]!, b[i]!);
    if (cmp !== 0) return cmp;
  }
  return a.length - b.length;
}

/**
 * Candidate ordering, as specified: max member registration seq first, then
 * rule id, then the member id sequence. The first key dominates so that an
 * older message never waits behind a newer one; the remaining keys make the
 * choice deterministic when two rules could take the same earliest message.
 */
export function compareCandidates(
  a: { maxMemberSeq: number; ruleId: string; memberIds: readonly string[] },
  b: { maxMemberSeq: number; ruleId: string; memberIds: readonly string[] },
): number {
  const seq = byNumber(a.maxMemberSeq, b.maxMemberSeq);
  if (seq !== 0) return seq;
  const rule = byString(a.ruleId, b.ruleId);
  if (rule !== 0) return rule;
  return compareMessageIds(a.memberIds, b.memberIds);
}

export function messageLabel(message: Message): string {
  return `${message.channel}:${message.id}@${message.seq}`;
}
