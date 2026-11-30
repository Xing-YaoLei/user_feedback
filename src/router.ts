/**
 * Indexed subscription router.
 *
 * `add`/`remove` maintain a compiled, structurally shared expression graph. On
 * each `match`, atoms are discovered through path-scoped indices and then
 * *verified* against their stored authoritative semantics before the boolean
 * graph is evaluated. Indexes therefore act as a candidate filter only:
 *
 *   indexed hits ≡ interpreter hits
 *
 * for every event, including array quantifiers, because verification calls the
 * same predicate/quantifier code as `matchesExpr`.
 *
 * Removing a subscription decrements reference counts along its graph. Shared
 * nodes stay interned and indexed while another subscription still reaches
 * them, so dropping one subscription never disturbs the others.
 */

import { NodeGraph, NodeKind } from "./graph.ts";
import { MISSING, lookup } from "./path.ts";
import { scalarKind } from "./types.ts";
import { matchesArrayQuantifier, matchesPredicate } from "./interpreter.ts";
import type { Expr, FieldPath, JsonPrimitive } from "./types.ts";

export type MatchStats = {
  /** Candidate atoms produced by the indices. */
  candidates: number;
  /** Candidates that verified true. */
  verified: number;
  /** Root subscriptions evaluated. */
  roots: number;
};

export class SubscriptionRouter {
  readonly graph = new NodeGraph();
  /** Root node id per subscription id. */
  private readonly roots = new Map<string, number>();
  /** Path-key cache so per-event verification does not re-parse JSON. */
  private readonly paths = new Map<string, FieldPath>();

  get size(): number {
    return this.roots.size;
  }

  add(id: string, expr: Expr): void {
    if (typeof id !== "string" || id.length === 0) {
      throw new TypeError("subscription id must be a non-empty string");
    }
    if (this.roots.has(id)) throw new TypeError(`duplicate subscription id ${JSON.stringify(id)}`);
    const root = this.graph.compile(expr);
    this.graph.adjustRootRefs(root, 1);
    this.roots.set(id, root);
  }

  remove(id: string): boolean {
    const root = this.roots.get(id);
    if (root === undefined) return false;
    this.roots.delete(id);
    const released: number[] = [];
    this.graph.adjustRootRefs(root, -1);
    this.graph.releaseIfUnused(root, released);
    return true;
  }

  has(id: string): boolean {
    return this.roots.has(id);
  }

  /** Subscription ids matching the event, in insertion order. */
  match(event: unknown): string[] {
    return this.matchWithStats(event).ids;
  }

  matchWithStats(event: unknown): { ids: string[]; stats: MatchStats } {
    const { trueAtoms, candidates } = this.collectTrueAtoms(event);
    const stats: MatchStats = {
      candidates,
      verified: trueAtoms.size,
      roots: this.roots.size,
    };
    const ids: string[] = [];
    for (const [id, root] of this.roots) {
      if (this.evaluate(root, trueAtoms)) ids.push(id);
    }
    return { ids, stats };
  }

  /**
   * Gather candidate atoms from the field indices, then verify each candidate
   * using authoritative semantics. Returns the set of atoms that are true.
   */
  private collectTrueAtoms(event: unknown): { trueAtoms: Set<number>; candidates: number } {
    const candidates = new Set<number>();
    for (const [field, indices] of this.graph.fields) {
      const path = this.pathOf(field);
      const value = lookup(event, path);
      if (value === MISSING) continue;
      // Every index type is consulted only for this path; absent paths never
      // reach an index at all.
      indices.presence.query(field, candidates);
      const kind = scalarKind(value);
      if (kind !== undefined) {
        indices.equality.query(value as JsonPrimitive, candidates);
        if (kind === "number" && Number.isInteger(value)) {
          indices.ranges.query(value as number, candidates);
        }
        if (kind === "string") {
          indices.prefixes.query(value as string, candidates);
        }
      }
      if (Array.isArray(value)) indices.arrays.queryPath(field, event, candidates);
    }

    const trueAtoms = new Set<number>();
    for (const atomId of candidates) {
      if (this.verifyAtom(atomId, event)) trueAtoms.add(atomId);
    }
    return { trueAtoms, candidates: candidates.size };
  }

  /**
   * Authoritative check for one atom against the event. `exists` is resolved
   * separately because it is true for present objects/arrays too, while the
   * scalar predicates (and the interpreter's `matchesPredicate`) are not.
   */
  private verifyAtom(atomId: number, event: unknown): boolean {
    const node = this.graph.node(atomId);
    if (node.quantifier !== undefined) {
      return matchesArrayQuantifier(node.quantifier.path, node.quantifier.children, event);
    }
    if (node.predicate !== undefined) {
      if (node.predicate.op === "exists") return lookup(event, node.predicate.path) !== MISSING;
      return matchesPredicate(node.predicate, event);
    }
    return false;
  }

  private evaluate(id: number, trueAtoms: Set<number>): boolean {
    const node = this.graph.node(id);
    switch (node.kind) {
      case NodeKind.Const:
        return node.constant;
      case NodeKind.Atom:
      case NodeKind.ArrayAtom:
        return trueAtoms.has(node.atomId);
      case NodeKind.Not:
        return !this.evaluate(node.children[0]!, trueAtoms);
      case NodeKind.And: {
        for (const child of node.children) {
          if (!this.evaluate(child, trueAtoms)) return false;
        }
        return true;
      }
      case NodeKind.Or: {
        for (const child of node.children) {
          if (this.evaluate(child, trueAtoms)) return true;
        }
        return false;
      }
    }
  }

  private pathOf(field: string): FieldPath {
    let path = this.paths.get(field);
    if (path === undefined) {
      path = JSON.parse(field) as FieldPath;
      this.paths.set(field, path);
    }
    return path;
  }

  /** Root node ids for introspection/tests. */
  rootIds(): Map<string, number> {
    return new Map(this.roots);
  }

  /** Path keys currently holding any indexed atom. */
  indexedPaths(): string[] {
    return [...this.graph.fields.keys()];
  }
}
