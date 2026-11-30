/**
 * Subscription rebinding.
 *
 * A business subscription id is stable, but the interest topic it points at
 * may be rebound concurrently in different regions. A single view resolves a
 * subscription to exactly one topic; several subscriptions may still select
 * the very same topic.
 *
 * Ordering rules under test:
 *   - a rebind issued after observing a newer binding carries a higher
 *     revision, so it always wins;
 *   - concurrent rebinds at the same revision are decided by the stable
 *     replica identity;
 *   - out-of-order incremental replay and checkpoint import select the same
 *     binding.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, Replica } from "../src/index.ts";
import type { BindOp, Op, OpId, SubscriptionId } from "../src/index.ts";
import { compareBindings } from "../src/index.ts";

const SUB = "subscription:business-42";
const OTHER_SUB = "subscription:business-43";
const OLD = "interest:old";
const EAST = "interest:east";
const WEST = "interest:west";

function key(id: OpId): string {
  return `${id.replicaId}#${id.seq}`;
}

/** The winner of a set of bind ops, using the library's public ordering. */
function winnerOf(ops: readonly BindOp[]): BindOp {
  return [...ops].sort((a, b) =>
    compareBindings(
      { subscription: a.subscription, interest: a.interest, revision: a.revision, id: a.id },
      { subscription: b.subscription, interest: b.interest, revision: b.revision, id: b.id },
    ),
  )[ops.length - 1];
}

test("one subscription contributes exactly one topic in a view", () => {
  const r = new Replica({ replicaId: "eu" });
  const first = r.bind(SUB, OLD);
  assert.equal(first.revision, 1);
  assert.deepEqual(r.subscriptionTopics(), [OLD]);
  assert.deepEqual(r.selectedTopics(), [OLD]);

  // Rebinding after observing the first binding uses a higher revision and
  // replaces the topic: the same identity never contributes two topics.
  const second = r.bind(SUB, EAST);
  assert.equal(second.revision, 2);
  assert.deepEqual(r.subscriptionTopics(), [EAST]);
  assert.deepEqual(r.selectedTopics(), [EAST]);
  assert.equal(r.bindingCount(), 1);
  assert.equal(r.topicOf(SUB), EAST);
});

test("multiple subscriptions may each contribute the same topic", () => {
  const r = new Replica({ replicaId: "eu" });
  r.bind(SUB, OLD);
  r.bind(OTHER_SUB, OLD);
  // Two identities, one topic in the visible set.
  assert.deepEqual(r.subscriptions(), [OTHER_SUB, SUB].sort());
  assert.deepEqual(r.subscriptionTopics(), [OLD]);
  assert.equal(r.bindingCount(), 2);
});

test("a rebind after observing a newer binding takes a higher revision", () => {
  const cluster = new Cluster(["eu", "us"]);
  cluster.get("eu").bind(SUB, OLD);
  cluster.exchange("eu", "us");
  assert.equal(cluster.get("us").bindingOf(SUB)!.revision, 1);

  // US observes revision 1 and rebinds to revision 2.
  const usBind = cluster.get("us").bind(SUB, WEST);
  assert.equal(usBind.revision, 2);
  cluster.exchange("eu", "us");
  assert.equal(cluster.get("eu").topicOf(SUB), WEST);

  // EU now observes revision 2 and rebinds to revision 3, which outranks it.
  const euBind = cluster.get("eu").bind(SUB, EAST);
  assert.equal(euBind.revision, 3);
  cluster.exchange("eu", "us");
  assert.equal(cluster.get("eu").topicOf(SUB), EAST);
  assert.equal(cluster.get("us").topicOf(SUB), EAST);
});

test("a stale explicit revision cannot outrank an observed newer binding", () => {
  const r = new Replica({ replicaId: "eu" });
  r.bind(SUB, OLD);
  r.bind(SUB, WEST); // revision 2 observed locally
  assert.throws(() => r.bind(SUB, EAST, 2), /must exceed observed 2/);
  assert.throws(() => r.bind(SUB, EAST, 1), /must exceed observed 2/);
  // A strictly higher explicit revision is accepted.
  const op = r.bind(SUB, EAST, 10);
  assert.equal(op.revision, 10);
  assert.equal(r.topicOf(SUB), EAST);
});

test("same revision is decided by the stable replica identity, not arrival order", () => {
  const cluster = new Cluster(["eu", "us"]);
  cluster.get("eu").bind(SUB, OLD);
  cluster.exchange("eu", "us");

  // Partition: both rebind from revision 1 to revision 2, to different topics.
  const euBind = cluster.get("eu").bind(SUB, EAST);
  const usBind = cluster.get("us").bind(SUB, WEST);
  assert.equal(euBind.revision, 2);
  assert.equal(usBind.revision, 2);

  const expected = winnerOf([euBind, usBind]);
  cluster.exchange("eu", "us");
  assert.equal(cluster.get("eu").topicOf(SUB), expected.interest);
  assert.equal(cluster.get("us").topicOf(SUB), expected.interest);

  // Reliable convergence is independent of which direction was delivered
  // first: rebuild two fresh replicas and apply in opposite orders.
  const forward = new Cluster(["x", "y"]);
  forward.get("x").importIncrement([euBind]);
  forward.get("x").importIncrement([usBind]);
  const backward = new Cluster(["x", "y"]);
  backward.get("x").importIncrement([usBind]);
  backward.get("x").importIncrement([euBind]);
  assert.equal(forward.get("x").topicOf(SUB), expected.interest);
  assert.equal(backward.get("x").topicOf(SUB), expected.interest);
  assert.equal(forward.get("x").topicOf(SUB), backward.get("x").topicOf(SUB));
});

test("out-of-order incremental replay and checkpoint import agree", () => {
  const cluster = new Cluster(["eu", "us", "apac"]);
  cluster.get("eu").bind(SUB, OLD);
  cluster.exchange("eu", "us");
  cluster.exchange("eu", "apac");

  // Concurrent same-revision rebinds to different topics.
  const euBind = cluster.get("eu").bind(SUB, EAST);
  const usBind = cluster.get("us").bind(SUB, WEST);
  cluster.exchange("eu", "us");

  // A lagging replica catches up from incremental ops supplied in reverse
  // order plus duplicates.
  const replay = new Replica({ replicaId: "replay" });
  const stream: Op[] = [euBind, usBind];
  for (const op of [...stream].reverse()) replay.apply(op);
  replay.apply(euBind);
  const expected = replay.topicOf(SUB);

  // A checkpoint of the converged replica must select the same topic.
  const checkpoint = cluster.get("eu").checkpoint();
  const imported = Replica.fromCheckpoint(checkpoint, "imported");
  assert.equal(imported.topicOf(SUB), expected);
  assert.equal(replay.topicOf(SUB), cluster.get("eu").topicOf(SUB));
  assert.equal(imported.topicOf(SUB), cluster.get("us").topicOf(SUB));

  // And the checkpoint survives a plain JSON round-trip.
  const json = JSON.parse(JSON.stringify(checkpoint));
  const jsonImported = Replica.fromCheckpoint(json, "json-imported");
  assert.equal(jsonImported.topicOf(SUB), expected);
});

test("rebinding is idempotent under duplicate delivery", () => {
  const cluster = new Cluster(["eu", "us"]);
  cluster.get("eu").bind(SUB, OLD);
  cluster.exchange("eu", "us");
  const bind = cluster.get("us").bind(SUB, WEST);
  cluster.exchange("eu", "us");
  const before = cluster.get("eu").topicOf(SUB);
  for (let i = 0; i < 3; i++) {
    cluster.get("eu").apply(bind);
    cluster.get("us").apply(bind);
  }
  assert.equal(cluster.get("eu").topicOf(SUB), before);
  assert.equal(cluster.get("us").topicOf(SUB), before);
});

test("two disconnected regions rebind one subscription; checkpoint reintegrates the laggard", () => {
  const EU = "eu";
  const US = "us";
  const APAC = "apac";
  const cluster = new Cluster([EU, US, APAC]);

  // A second subscription keeps the old topic alive independently.
  cluster.get(EU).bind(SUB, OLD);
  cluster.get(EU).bind(OTHER_SUB, OLD);
  cluster.exchange(EU, US);
  cluster.exchange(EU, APAC);
  assert.deepEqual(cluster.get(APAC).selectedTopics(), [OLD]);

  // EU and US are partitioned from each other (and APAC is disconnected).
  // Each rebinds the *same* subscription from OLD to a different new topic.
  const euBind = cluster.get(EU).bind(SUB, EAST);
  const usBind = cluster.get(US).bind(SUB, WEST);
  assert.equal(euBind.revision, usBind.revision, "concurrent rebinds share a revision");
  assert.notEqual(euBind.interest, usBind.interest);

  // Exchange the operations: everyone that merges agrees on one topic.
  cluster.exchange(EU, US);
  const expected = winnerOf([euBind, usBind]).interest;
  assert.equal(cluster.get(EU).topicOf(SUB), expected);
  assert.equal(cluster.get(US).topicOf(SUB), expected);
  assert.ok([EAST, WEST].includes(expected));

  // The old topic survives only because the other subscription still names it.
  assert.ok(cluster.get(EU).selects(OLD), "other subscription keeps OLD visible");
  assert.ok(cluster.get(EU).selects(expected));

  // APAC is still lagging. Retire it so reclamation can fold history, then
  // reclaim the now-cleanable log.
  const hw = cluster.get(APAC).localHighWater();
  cluster.retire(APAC);
  const gc = cluster.collectGarbage();
  assert.ok(gc.safe.size >= 1, "reclamation advanced past the retired laggard");
  assert.ok(
    [...gc.results.values()].some((r) => r.droppedLogEntries > 0),
    "cleanable history was actually reclaimed",
  );
  // APAC now sits behind a reclaimed floor: a plain increment cannot repair
  // it, so it must reintegrate from a checkpoint.
  assert.equal(cluster.needsCheckpoint(EU, APAC), true, "laggard is behind the floor");

  // Reclamation drops cleanable log entries but must not lose the *materialized*
  // binding: the selected topic is state, not history.
  assert.equal(cluster.get(EU).topicOf(SUB), expected, "binding survives reclamation");
  assert.equal(cluster.get(US).topicOf(SUB), expected, "binding survives reclamation");
  assert.equal(cluster.get(EU).topicOf(OTHER_SUB), OLD, "other binding survives reclamation");

  // APAC returns from a full checkpoint under a brand-new identity.
  const apac2 = cluster.reviveFromCheckpoint("apac2", EU);
  assert.equal(apac2.topicOf(SUB), expected, "checkpoint selects the same new topic");
  assert.ok(apac2.selects(OLD), "checkpoint keeps the other subscription's OLD topic");
  assert.equal(apac2.topicOf(OTHER_SUB), OLD);

  // Everyone converges on the same selected view.
  cluster.exchange(EU, US);
  cluster.exchange(EU, "apac2");
  cluster.exchange(US, "apac2");
  assert.deepEqual(cluster.selectedTopicsOf(EU), cluster.selectedTopicsOf("apac2"));
  assert.deepEqual(cluster.selectedTopicsOf(US), cluster.selectedTopicsOf("apac2"));
  assert.deepEqual(cluster.selectedTopicsOf("apac2"), [OLD, expected].sort());
  assert.equal(cluster.selectedTopicsOf(EU).filter((t) => t === OLD).length, 1);

  // Once the other subscription also moves away, the old topic disappears.
  cluster.get(EU).bind(OTHER_SUB, EAST);
  cluster.exchange(EU, US);
  cluster.exchange(EU, "apac2");
  cluster.exchange(US, "apac2");
  assert.ok(!cluster.get("apac2").selects(OLD), "OLD vanishes with its last reference");
  assert.deepEqual(cluster.selectedTopicsOf("apac2"), [EAST, expected].sort());
  assert.ok(cluster.selectedTopicsOf("apac2").every((t) => t !== OLD));
});

test("rebinding does not resurrect a retracted add-token topic", () => {
  const cluster = new Cluster(["a", "b"]);
  const INTEREST = "interest:token";
  cluster.get("a").add(INTEREST);
  cluster.get("b").bind(SUB, INTEREST);
  cluster.exchange("a", "b");
  assert.ok(cluster.get("a").selects(INTEREST));
  // Retract every observed add token for the interest.
  cluster.get("b").retract(INTEREST);
  cluster.exchange("a", "b");
  // The add token is gone, but the subscription still names the topic: it
  // remains selected, by exactly one identity.
  assert.equal(cluster.get("a").liveTokenCount(), 0);
  assert.ok(cluster.get("a").selects(INTEREST));
  assert.deepEqual(cluster.get("a").subscriptionTopics(), [INTEREST]);
  assert.equal(cluster.get("a").bindingCount(), 1);
  void key;
});

test("randomized rebinds converge and match a reference model", () => {
  const ids = ["n1", "n2", "n3", "n4"];
  const topics = ["interest:a", "interest:b", "interest:c", "interest:d"];
  const subs = ["sub:1", "sub:2", "sub:3"];
  for (const seed of [3, 8, 21, 34]) {
    let state = (0x9e3779b9 ^ seed) >>> 0;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const cluster = new Cluster(ids);
    const emitted: BindOp[] = [];
    for (let step = 0; step < 40; step++) {
      const id = ids[Math.floor(next() * ids.length)];
      const sub = subs[Math.floor(next() * subs.length)];
      const topic = topics[Math.floor(next() * topics.length)];
      try {
        emitted.push(cluster.get(id).bind(sub, topic));
      } catch {
        // Revision would not exceed what this replica already observed; skip.
      }
      if (next() < 0.35) {
        const target = ids[Math.floor(next() * ids.length)];
        if (target !== id) cluster.exchange(id, target, 2);
      }
    }
    // Full delivery of every emitted op to everyone, shuffled per recipient.
    for (const id of ids) {
      const incoming = [...emitted].sort(() => next() - 0.5);
      cluster.get(id).importIncrement(incoming);
    }
    const reference = new Replica({ replicaId: "model" });
    for (const op of emitted) reference.apply(op);
    for (const id of ids) {
      assert.deepEqual(
        cluster.get(id).subscriptionTopics(),
        reference.subscriptionTopics(),
        `seed ${seed}: ${id} diverged from model`,
      );
      assert.deepEqual(cluster.selectedTopicsOf(id), reference.selectedTopics());
      for (const sub of subs) {
        assert.equal(cluster.topicOf(id, sub), reference.topicOf(sub), `${id} ${sub}`);
      }
    }
  }
});
