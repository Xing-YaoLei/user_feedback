/**
 * In-memory implementation of the persistence port.
 *
 * `save` is an optimistic compare-and-set on the version: it only succeeds
 * when the caller's expected version matches the stored one. Each successful
 * save produces a fresh, deep-cloned snapshot so callers can never mutate
 * persisted history by holding an old reference.
 */

import { StateConflictError } from '../errors.ts';
import type { ActorId, PersistedState, StateStore } from '../types.ts';

export interface SaveRecord<S> {
  actorId: ActorId;
  version: number;
  state: S;
  at: number;
}

export class InMemoryStateStore<S> implements StateStore<S> {
  private readonly rows = new Map<ActorId, PersistedState<S>>();
  readonly saveLog: SaveRecord<S>[] = [];
  conflictCount = 0;

  async load(actorId: ActorId): Promise<PersistedState<S> | null> {
    const row = this.rows.get(actorId);
    return row ? structuredClone(row) : null;
  }

  async save(
    actorId: ActorId,
    state: S,
    expectedVersion: number,
  ): Promise<PersistedState<S>> {
    const current = this.rows.get(actorId);
    const currentVersion = current ? current.version : 0;
    if (currentVersion !== expectedVersion) {
      this.conflictCount += 1;
      throw new StateConflictError(actorId, expectedVersion, currentVersion);
    }
    const next: PersistedState<S> = {
      version: currentVersion + 1,
      state: structuredClone(state),
    };
    this.rows.set(actorId, structuredClone(next));
    this.saveLog.push({
      actorId,
      version: next.version,
      state: structuredClone(state),
      at: this.saveLog.length,
    });
    return structuredClone(next);
  }

  /** Test helper: read the current row without going through load(). */
  peek(actorId: ActorId): PersistedState<S> | null {
    const row = this.rows.get(actorId);
    return row ? structuredClone(row) : null;
  }

  get savedActorCount(): number {
    return this.rows.size;
  }
}
