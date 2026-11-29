/**
 * Simulation helpers for callers (tests and the demo).
 *
 * The module under test is transport-agnostic; these helpers make it easy to
 * reproduce message loss, reordering-free deliveries and other faults on top of
 * the deterministic in-memory transport.
 */
import type { ControlMessage } from './protocol.ts';

export interface DropRule {
  readonly kind: 'view-message' | ControlMessage['kind'] | 'any';
  readonly from?: string;
  readonly to?: string;
  readonly seq?: number;
  /** When set, only this round's control messages match. */
  readonly round?: number;
  /** One-shot: consume the rule after it matches once. */
  readonly once?: boolean;
}

export interface DropLog {
  readonly matches: { from: string; to: string; message: unknown }[];
}

export function messageKind(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  return (message as { kind?: string }).kind;
}

export function messageSeq(message: unknown): number | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  return (message as { seq?: number }).seq;
}

export function messageRound(message: unknown): number | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  return (message as { round?: number }).round;
}

export function messageView(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  return (message as { view?: string }).view;
}

export function matchesRule(
  rule: DropRule,
  from: string,
  to: string,
  message: unknown,
): boolean {
  if (rule.kind !== 'any' && messageKind(message) !== rule.kind) return false;
  if (rule.from !== undefined && rule.from !== from) return false;
  if (rule.to !== undefined && rule.to !== to) return false;
  if (rule.seq !== undefined && messageSeq(message) !== rule.seq) return false;
  if (rule.round !== undefined && messageRound(message) !== rule.round) {
    return false;
  }
  return true;
}

export interface Interceptable {
  intercept(
    predicate: (from: string, to: string, message: unknown) => boolean,
  ): void;
}

/**
 * Install a mutable drop-rule list on a transport. Push rules to drop matching
 * messages; clear the array to let everything through again. Every match is
 * recorded so a test can assert the fault actually happened.
 */
export function installDropRules(transport: Interceptable): {
  rules: DropRule[];
  log: DropLog;
} {
  const rules: DropRule[] = [];
  const log: DropLog = { matches: [] };
  transport.intercept((from, to, message) => {
    for (let index = 0; index < rules.length; index += 1) {
      const rule = rules[index];
      if (!matchesRule(rule, from, to, message)) continue;
      log.matches.push({ from, to, message });
      if (rule.once === true) rules.splice(index, 1);
      return false;
    }
    return true;
  });
  return { rules, log };
}
