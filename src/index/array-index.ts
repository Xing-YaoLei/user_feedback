/**
 * Array-quantifier index, keyed by the absolute array path.
 *
 * A registered group is an `ArrayQuantifier` whose subconditions use paths
 * relative to an element. The group is stored once per distinct atom id under
 * its array path, so many subscriptions sharing the same condition share the
 * registration and removing one does not disturb the others.
 *
 * The index never re-implements element semantics: it hands the group to the
 * reference interpreter with the *event* as the scope root. That keeps indexed
 * hits bit-for-bit identical to `matchesExpr`, including the rule that all
 * subconditions must hold inside one and the same object element.
 *
 * Candidate discovery is still path-scoped: only groups registered under the
 * event's array path are visited, so an event without that array never scans
 * them at all.
 */

import { matchesArrayQuantifier } from "../interpreter.ts";
import type { ArrayQuantifier } from "../types.ts";

export interface ArrayGroupAtom {
  id: number;
  pathKey: string;
  /** Authoritative group, with an absolute `path` and element-relative children. */
  expr: ArrayQuantifier;
}

export class ArrayIndex {
  private readonly byPath = new Map<string, Map<number, ArrayGroupAtom>>();
  private readonly byAtom = new Map<number, string>();
  private atomCount = 0;

  get size(): number {
    return this.atomCount;
  }

  get pathCount(): number {
    return this.byPath.size;
  }

  add(atom: ArrayGroupAtom): void {
    let groups = this.byPath.get(atom.pathKey);
    if (groups === undefined) {
      groups = new Map();
      this.byPath.set(atom.pathKey, groups);
    }
    if (groups.has(atom.id)) return;
    groups.set(atom.id, atom);
    this.byAtom.set(atom.id, atom.pathKey);
    this.atomCount += 1;
  }

  remove(atomId: number): boolean {
    const pathKey = this.byAtom.get(atomId);
    if (pathKey === undefined) return false;
    this.byAtom.delete(atomId);
    const groups = this.byPath.get(pathKey)!;
    groups.delete(atomId);
    if (groups.size === 0) this.byPath.delete(pathKey);
    this.atomCount -= 1;
    return true;
  }

  has(pathKey: string, atomId: number): boolean {
    return this.byPath.get(pathKey)?.has(atomId) ?? false;
  }

  /** Group record for an atom, if registered. */
  group(atomId: number): ArrayGroupAtom | undefined {
    const pathKey = this.byAtom.get(atomId);
    if (pathKey === undefined) return undefined;
    return this.byPath.get(pathKey)!.get(atomId);
  }

  /**
   * Exact truth for one registered group against an arbitrary scope root
   * (`event` at top level, or an element for nested quantifiers).
   */
  matches(atomId: number, scope: unknown): boolean {
    const group = this.group(atomId);
    if (group === undefined) return false;
    return matchesArrayQuantifier(group.expr.path, group.expr.children, scope);
  }

  /**
   * Collect groups under `pathKey` that match `scope`. Only groups registered
   * for that array path are considered. Returns the number of group checks.
   */
  queryPath(pathKey: string, scope: unknown, out: Set<number>): number {
    const groups = this.byPath.get(pathKey);
    if (groups === undefined) return 0;
    let checks = 0;
    for (const group of groups.values()) {
      checks += 1;
      if (matchesArrayQuantifier(group.expr.path, group.expr.children, scope)) out.add(group.id);
    }
    return checks;
  }

  clear(): void {
    this.byPath.clear();
    this.byAtom.clear();
    this.atomCount = 0;
  }

  /**
   * Snapshot of registered groups per array path. `elements` is the number of
   * distinct group atoms on that path (not event elements).
   */
  paths(): Array<{ pathKey: string; atoms: number[]; elements: number }> {
    return [...this.byPath].map(([pathKey, groups]) => ({
      pathKey,
      atoms: [...groups.keys()],
      elements: groups.size,
    }));
  }
}
