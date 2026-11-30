/**
 * Field-scoped indices.
 *
 * Every atom is tagged with its field path and indexed inside a per-path
 * container. Routing only touches containers for paths whose atoms take part
 * in the expression graph, and within a container only the buckets selected by
 * the event's value. Paths absent from the event are not visited through the
 * positive indices at all.
 *
 * Array quantifiers live in their own `ArrayIndex`, keyed by the array path.
 * They share the same atom-id registration bookkeeping so removal is exact and
 * a shared group stays live while any subscription still references it.
 */

import { ArrayIndex } from "./array-index.ts";
import { EqualityIndex } from "./equality-index.ts";
import { PrefixIndex } from "./prefix-index.ts";
import { PresenceIndex } from "./presence-index.ts";
import { RangeIndex } from "./range-index.ts";
import { isArrayQuantifier } from "../types.ts";
import type { ArrayQuantifier, JsonPrimitive } from "../types.ts";

export class FieldIndices {
  readonly presence = new PresenceIndex();
  readonly equality = new EqualityIndex();
  readonly ranges = new RangeIndex();
  readonly prefixes = new PrefixIndex();
  readonly arrays = new ArrayIndex();

  /** Per-atom registration records, so removal is exact. */
  private readonly registrations = new Map<number, Registration>();

  add(atomId: number, atom: AtomForIndex): void {
    const registration: Registration = { atomId, atom };
    this.registrations.set(atomId, registration);
    if (isArrayQuantifier(atom)) {
      const canonical: ArrayQuantifier = { op: "some", path: atom.path, children: atom.children };
      this.arrays.add({ id: atomId, pathKey: JSON.stringify(atom.path), expr: canonical });
      return;
    }
    switch (atom.op) {
      case "exists":
        this.presence.add(atomId, atom.pathKey);
        return;
      case "eq":
        this.equality.add(atomId, atom.value);
        return;
      case "range":
        this.ranges.add({ id: atomId, min: atom.min, max: atom.max });
        return;
      case "prefix":
        this.prefixes.add(atomId, atom.prefix);
        return;
    }
  }

  remove(atomId: number): boolean {
    const registration = this.registrations.get(atomId);
    if (registration === undefined) return false;
    this.registrations.delete(atomId);
    const atom = registration.atom;
    if (isArrayQuantifier(atom)) {
      this.arrays.remove(atomId);
      return true;
    }
    switch (atom.op) {
      case "some":
        // Unreachable after the guard, kept for exhaustiveness.
        this.arrays.remove(atomId);
        return true;
      case "exists":
        this.presence.remove(atomId, atom.pathKey);
        return true;
      case "eq":
        this.equality.remove(atomId, atom.value);
        return true;
      case "range":
        this.ranges.remove({ id: atomId, min: atom.min, max: atom.max });
        return true;
      case "prefix":
        this.prefixes.remove(atomId, atom.prefix);
        return true;
    }
  }

  get atomCount(): number {
    return this.registrations.size;
  }

  /** Registration record for an atom id, if any. */
  atom(atomId: number): AtomForIndex | undefined {
    return this.registrations.get(atomId)?.atom;
  }

  /** True when this container owns a registration for the atom id. */
  has(atomId: number): boolean {
    return this.registrations.has(atomId);
  }

  /** Registered atom ids, in insertion order. */
  atomIds(): number[] {
    return [...this.registrations.keys()];
  }

  clear(): void {
    this.presence.clear();
    this.equality.clear();
    this.ranges.clear();
    this.prefixes.clear();
    this.arrays.clear();
    this.registrations.clear();
  }
}

export type IndexedAtom =
  | { op: "exists"; pathKey: string }
  | { op: "eq"; value: JsonPrimitive }
  | { op: "range"; min: number | null; max: number | null }
  | { op: "prefix"; prefix: string }
  | ArrayQuantifier;

type AtomForIndex = IndexedAtom;

type Registration = {
  atomId: number;
  atom: AtomForIndex;
};
