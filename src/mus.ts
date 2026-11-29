/**
 * Minimal unsatisfiable core (MUS) search.
 *
 * Extracted from the negotiation driver so both the plain optimizer driver and
 * the smooth-renegotiation driver can run the same, independently tested
 * deletion-based MUS machinery. The search is an explicit stack machine:
 * `stepMus` performs one budgeted unit of work and reports how many search
 * nodes it consumed, which makes step budgets and serialized progress exact
 * and replayable.
 *
 * Invariant: `current` starts as the full dimension and is always
 * unsatisfiable. For each candidate id, test `current \ {id}`:
 *  - satisfiable  -> id is necessary; keep it and remember a witness,
 *  - unsatisfiable -> id is redundant; drop it.
 * Later test sets only shrink, so a witness for a larger satisfiable set also
 * satisfies the final core minus that constraint.
 */

import type {
  MusSearchProgress,
  ProtocolVersion,
  Witness,
} from './types.ts';
import {
  buildSpace,
  createSatState,
  advanceSat,
  selectedFeatures,
  type SatState,
} from './search.ts';
import { maskFromString, maskToString, commonProtocols, type Problem } from './problem.ts';
import { InvalidProgressError } from './errors.ts';

export type Dimension = 'protocol' | 'feature';

export interface PendingCheck {
  readonly subset: readonly string[];
  readonly testedId: string;
  readonly protocolVersion: ProtocolVersion | null;
  readonly sat: SatState | null;
  readonly satisfiable: boolean | null;
  readonly witness: Witness | null;
}

export interface MusState {
  readonly dimension: Dimension;
  readonly ruleOrder: readonly string[];
  current: Set<string>;
  cursor: number;
  readonly witnesses: Map<string, Witness>;
  check: PendingCheck | null;
  done: boolean;
  core: string[] | null;
}

export function createMus(problem: Problem, dimension: Dimension): MusState {
  const ruleOrder = (
    dimension === 'protocol'
      ? problem.protocolRules.map((rule) => rule.id)
      : problem.featureRules.map((rule) => rule.id)
  )
    .slice()
    .sort();
  return {
    dimension,
    ruleOrder,
    current: new Set(ruleOrder),
    cursor: 0,
    witnesses: new Map(),
    check: null,
    done: false,
    core: null,
  };
}

/**
 * Advance the deletion loop by one budgeted unit, returning nodes consumed.
 */
export function stepMus(problem: Problem, mus: MusState): number {
  if (mus.check !== null) {
    return advanceCheck(problem, mus);
  }

  if (mus.cursor < mus.ruleOrder.length) {
    const testedId = mus.ruleOrder[mus.cursor];
    if (!mus.current.has(testedId)) {
      mus.cursor += 1;
      return 0;
    }
    const subset = mus.ruleOrder.filter((id) => id !== testedId && mus.current.has(id));
    mus.check = startCheck(problem, mus.dimension, subset, testedId);
    return 1;
  }

  mus.done = true;
  mus.core = mus.ruleOrder.filter((id) => mus.current.has(id));
  return 1;
}

function advanceCheck(problem: Problem, mus: MusState): number {
  const pending = mus.check!;
  if (pending.satisfiable !== null) {
    applyCheck(mus);
    return 0;
  }
  const sat = pending.sat;
  if (sat === null) {
    mus.check = { ...pending, satisfiable: false, witness: null };
    return 0;
  }
  const verdict = advanceSat(sat);
  if (verdict === 'found') {
    mus.check = {
      ...pending,
      satisfiable: true,
      witness: {
        protocolVersion: pending.protocolVersion!,
        features: selectedFeatures(problem, sat.foundMask ?? 0n),
      },
    };
  } else if (verdict === 'unsat') {
    mus.check = { ...pending, satisfiable: false, witness: null };
  }
  return 1;
}

function startCheck(
  problem: Problem,
  dimension: Dimension,
  subset: readonly string[],
  testedId: string,
): PendingCheck {
  const protocols = commonProtocols(problem, new Set(subset));

  if (dimension === 'protocol') {
    if (protocols.length === 0) {
      return {
        subset,
        testedId,
        protocolVersion: null,
        sat: null,
        satisfiable: false,
        witness: null,
      };
    }
    return {
      subset,
      testedId,
      protocolVersion: protocols[0],
      sat: null,
      satisfiable: true,
      witness: { protocolVersion: protocols[0], features: [] },
    };
  }

  const globalProtocols = commonProtocols(problem, new Set(problem.ruleIds));
  if (globalProtocols.length === 0) {
    throw new Error('Feature core requested although no common protocol exists.');
  }
  return {
    subset,
    testedId,
    protocolVersion: globalProtocols[0],
    sat: createSatState(buildSpace(problem, new Set(subset), problem.request.featureUniverse)),
    satisfiable: null,
    witness: null,
  };
}

function applyCheck(mus: MusState): void {
  const check = mus.check;
  if (check === null || check.satisfiable === null) {
    throw new Error('applyCheck called before the check was resolved.');
  }
  if (check.satisfiable) {
    mus.witnesses.set(check.testedId, check.witness!);
  } else {
    mus.current.delete(check.testedId);
  }
  mus.cursor += 1;
  mus.check = null;
}

/* -------------------------------------------------------------------------- */
/* Serialization / restore                                                    */
/* -------------------------------------------------------------------------- */

export function serializeMus(mus: MusState, problem: Problem): MusSearchProgress {
  return {
    dimension: mus.dimension,
    ruleOrder: [...mus.ruleOrder],
    currentIds: mus.ruleOrder.filter((id) => mus.current.has(id)),
    cursor: mus.cursor,
    witnesses: [...mus.witnesses.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([removedConstraintId, witness]) => ({ removedConstraintId, witness })),
    check:
      mus.check === null
        ? null
        : {
            subsetIds: [...mus.check.subset],
            testedId: mus.check.testedId,
            protocolVersion: mus.check.protocolVersion,
            sat:
              mus.check.sat === null
                ? null
                : {
                    stack: mus.check.sat.stack.map((frame) => ({
                      depth: frame.depth,
                      mask: maskToString(frame.mask),
                      branch: frame.branch,
                    })),
                    foundFeatures:
                      mus.check.sat.foundMask === null
                        ? null
                        : selectedFeatures(problem, mus.check.sat.foundMask),
                    complete: mus.check.sat.done,
                  },
            satisfiable: mus.check.satisfiable,
            witness: mus.check.witness,
          },
    complete: mus.done,
    coreIds: mus.core === null ? null : [...mus.core],
  };
}

export function restoreMus(problem: Problem, serialized: MusSearchProgress): MusState {
  const mus: MusState = {
    dimension: serialized.dimension,
    ruleOrder: [...serialized.ruleOrder],
    current: new Set(serialized.currentIds),
    cursor: serialized.cursor,
    witnesses: new Map(serialized.witnesses.map((w) => [w.removedConstraintId, w.witness])),
    check: null,
    done: serialized.complete,
    core: serialized.coreIds === null ? null : [...serialized.coreIds],
  };

  for (const id of mus.ruleOrder) {
    if (!problem.ruleById.has(id)) {
      throw new InvalidProgressError(`Progress references unknown constraint ${JSON.stringify(id)}.`);
    }
  }
  for (const proven of serialized.witnesses) {
    if (!problem.ruleById.has(proven.removedConstraintId)) {
      throw new InvalidProgressError(
        `Progress witness references unknown constraint ${JSON.stringify(proven.removedConstraintId)}.`,
      );
    }
  }

  if (serialized.check !== null) {
    const check = serialized.check;
    let sat: SatState | null = null;
    if (check.sat !== null) {
      sat = createSatState(buildSpace(problem, new Set(check.subsetIds), problem.request.featureUniverse));
      sat.stack.length = 0;
      for (const frame of check.sat.stack) {
        sat.stack.push({
          depth: frame.depth,
          mask: maskFromString(frame.mask),
          branch: frame.branch,
        });
      }
      sat.foundMask = null;
      sat.done = check.sat.complete;
    }
    mus.check = {
      subset: [...check.subsetIds],
      testedId: check.testedId,
      protocolVersion: check.protocolVersion,
      sat,
      satisfiable: check.satisfiable,
      witness: check.witness,
    };
  }

  return mus;
}

/** Sorted core rule ids once the MUS loop has finished. */
export function finishedCoreIds(mus: MusState): string[] {
  if (mus.core === null || mus.core.length === 0) {
    throw new Error('Internal error: finished MUS without a core.');
  }
  return mus.core;
}
