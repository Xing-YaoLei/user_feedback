/**
 * Model-based stress test.
 *
 * A tiny independent reference model computes visibility from the raw
 * operation stream (a retraction kills exactly the add identities it names).
 * Replicas built through the library must agree with it after any interleaving
 * of faulty delivery, and must agree with each other.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster } from "../src/index.ts";
import type { Op, OpId, ReplicaId } from "../src/index.ts";
import { assertConverged, rng, shuffle } from "./helpers.ts";

const INTERESTS = ["i/a", "i/b", "i/c", "i/d", "i/e"];

interface ModelState {
  adds: Set<string>;
  interestOf: Map<string, string>;
  dead: Set<string>;
}

function key(id: OpId): string {
  return `${id.replicaId}#${id.seq}`;
}

function modelVisible(m: ModelState): string[] {
  const out = new Set<string>();
  for (const k of m.adds) {
    if (m.dead.has(k)) continue;
    out.add(m.interestOf.get(k)!);
  }
  return [...out].sort();
}

function applyToModel(m: ModelState, op: Op): void {
  if (op.kind === "add") {
    m.adds.add(key(op.id));
    m.interestOf.set(key(op.id), op.interest);
  } else {
    for (const t of op.targets) m.dead.add(key(t));
  }
}

test("randomized streams match an independent reference model", () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const ids: ReplicaId[] = ["a", "b", "c", "d"];
    const cluster = new Cluster(ids);
    const rand = rng(seed * 100 + 3);
    const all: Op[] = [];
    const model: ModelState = {
      adds: new Set(),
      interestOf: new Map(),
      dead: new Set(),
    };

    for (let round = 0; round < 10; round++) {
      for (const id of ids) {
        const interest = INTERESTS[Math.floor(rand() * INTERESTS.length)];
        const r = cluster.get(id);
        const op = rand() < 0.6 ? r.add(interest) : r.retract(interest);
        all.push(op);
        applyToModel(model, op);
      }
      // Random pairwise sync to make retractions race with unobserved adds.
      for (let k = 0; k < 3; k++) {
        const a = ids[Math.floor(rand() * ids.length)];
        const b = ids[Math.floor(rand() * ids.length)];
        if (a !== b) cluster.exchange(a, b, 2);
      }
    }

    // Deliver the entire stream (shuffled, with duplicates) to every replica
    // that does not already have it.
    for (const id of ids) {
      const incoming = shuffle(all.filter((op) => op.id.replicaId !== id), rng(seed + ids.indexOf(id)));
      cluster.get(id).importIncrement(incoming);
      // Duplicate a random slice.
      cluster.get(id).importIncrement(incoming.slice(0, Math.floor(incoming.length / 3)));
    }
    assertConverged(cluster, ids);
    // Model agreement. Own ops were generated locally; others were delivered.
    for (const id of ids) {
      assert.deepEqual(
        cluster.get(id).interests(),
        modelVisible(model),
        `seed ${seed} replica ${id} diverged from model`,
      );
    }
  }
});

test("interleaved partial delivery never violates the model", () => {
  for (const seed of [11, 12, 13]) {
    const ids: ReplicaId[] = ["p", "q", "r"];
    const cluster = new Cluster(ids);
    const rand = rng(seed);
    const all: Op[] = [];
    const model: ModelState = { adds: new Set(), interestOf: new Map(), dead: new Set() };

    for (let step = 0; step < 40; step++) {
      const id = ids[Math.floor(rand() * ids.length)];
      const interest = INTERESTS[Math.floor(rand() * INTERESTS.length)];
      const r = cluster.get(id);
      if (rand() < 0.5) {
        const op = r.add(interest);
        all.push(op);
        applyToModel(model, op);
      } else {
        const op = r.retract(interest);
        all.push(op);
        applyToModel(model, op);
      }
      // Occasionally flush a random chunk of accumulated ops to a peer.
      if (all.length > 0 && rand() < 0.3) {
        const target = ids[Math.floor(rand() * ids.length)];
        const chunk = all.slice(Math.floor(rand() * all.length));
        cluster.get(target).importIncrement(shuffle(chunk, rand));
      }
    }
    // Final full delivery.
    for (const id of ids) {
      const incoming = all.filter((op) => op.id.replicaId !== id);
      cluster.get(id).importIncrement(shuffle([...incoming, ...incoming.slice(0, 5)], rand));
    }
    assertConverged(cluster, ids);
    for (const id of ids) {
      assert.deepEqual(cluster.get(id).interests(), modelVisible(model));
    }
  }
});
