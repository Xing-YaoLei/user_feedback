/** Re-export fault helpers from the shipped `sim` module for tests. */
export {
  installDropRules,
  matchesRule,
  messageKind,
  messageRound,
  messageSeq,
  messageView,
} from '../src/sim.ts';
export type { DropLog, DropRule } from '../src/sim.ts';
