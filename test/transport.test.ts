import test from "node:test";
import assert from "node:assert/strict";

import { BroadcastNode } from "../src/kernel.ts";
import { ControlledNetwork, seededRandom } from "../src/transport.ts";
import type { Message, OutboundMessage, Transport } from "../src/protocol.ts";
import { instanceId } from "../src/protocol.ts";
import { color } from "./fixtures.ts";

const MEMBERS = ["a", "b", "c", "d"];

test("the transport stamps the authenticated sender, not the caller", () => {
  const network = new ControlledNetwork(MEMBERS);
  const transport = network.transportFor("b");
  // A member tries to write someone else's name into the message object.
  const spoof = {
    type: "relay",
    sender: "a",
    payload: { ref: { source: "a", seq: 0 }, value: color },
  } as unknown as OutboundMessage;
  transport.broadcast(spoof);
  const delivered: Message[] = [];
  network.transportFor("c").onMessage((message) => delivered.push(message));
  network.drainFully("fifo");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].sender, "b", "the transport rewrites sender to the real one");
});

test("queued packets are frozen against post-send mutation", () => {
  const network = new ControlledNetwork(MEMBERS);
  const transport = network.transportFor("a");
  const payload = { ref: { source: "a", seq: 0 }, value: { score: 1 } };
  transport.broadcast({ type: "relay", payload });
  // Mutating the original object afterwards must not change what arrives.
  (payload.value as { score: number }).score = 999;
  payload.ref.seq = 42;
  const delivered: Message[] = [];
  network.transportFor("b").onMessage((message) => delivered.push(message));
  network.drainFully("fifo");
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0].payload, { ref: { source: "a", seq: 0 }, value: { score: 1 } });
});

test("a held member neither sends nor receives while held", () => {
  const network = new ControlledNetwork(MEMBERS);
  const delivered: Message[] = [];
  network.transportFor("b").onMessage((message) => delivered.push(message));
  network.hold("b");
  network.transportFor("a").broadcast({ type: "relay", payload: { ref: { source: "a", seq: 0 }, value: color } });
  network.drainFully("fifo");
  assert.equal(delivered.length, 0, "nothing is delivered to a held member");
  network.release("b");
  network.transportFor("a").broadcast({ type: "relay", payload: { ref: { source: "a", seq: 0 }, value: color } });
  network.drainFully("fifo");
  assert.equal(delivered.length, 1, "traffic resumes after release");
});

test("duplicate delivery is governed by the configured copier", () => {
  const network = new ControlledNetwork(MEMBERS, { extraCopies: (from) => (from === "a" ? 2 : 0) });
  const delivered: Message[] = [];
  network.transportFor("b").onMessage((message) => delivered.push(message));
  network.transportFor("a").send("b", {
    type: "relay",
    payload: { ref: { source: "a", seq: 0 }, value: color },
  });
  network.drainFully("fifo");
  assert.equal(delivered.length, 3);
  for (const message of delivered) assert.equal(message.sender, "a");
});

test("shuffle order is reproducible for a given seed", () => {
  const run = (): string[] => {
    const network = new ControlledNetwork(MEMBERS, { random: seededRandom(17) });
    const seen: string[] = [];
    for (const member of MEMBERS) {
      network.transportFor(member).onMessage((message) => {
        seen.push(`${message.sender}>${message.payload.ref.seq}`);
      });
    }
    for (let seq = 0; seq < 3; seq += 1) {
      network.transportFor("a").broadcast({
        type: "relay",
        payload: { ref: { source: "a", seq }, value: color },
      });
    }
    network.drainFully("shuffle", seededRandom(17));
    return seen;
  };
  assert.deepEqual(run(), run());
});

test("network rejects self-sends and unknown recipients", () => {
  const network = new ControlledNetwork(MEMBERS);
  const transport = network.transportFor("a");
  assert.throws(
    () => transport.send("a", { type: "relay", payload: { ref: { source: "a", seq: 0 }, value: color } }),
    /must not send to themselves/,
  );
  assert.throws(
    () => transport.send("zz", { type: "relay", payload: { ref: { source: "a", seq: 0 }, value: color } }),
    /unknown recipient/,
  );
});

/**
 * A deliberately awkward transport: every send is delivered synchronously,
 * immediately, which re-enters the receiver *during* the sender's own handler.
 * A kernel that mutated shared state across a send would corrupt itself here.
 */
test("a synchronously delivering transport does not break the kernel", () => {
  const handlers = new Map<string, (message: Message) => void>();
  const deliveries = new Map<string, Array<{ instance: string; value: unknown }>>();
  for (const member of MEMBERS) deliveries.set(member, []);

  const transportFor = (localId: string): Transport => ({
    localId,
    send: (to, message) => {
      const handler = handlers.get(to);
      if (handler === undefined) return;
      // Deliver immediately: this executes while the sender is still inside
      // its own message handler.
      handler({ ...structuredClone(message), sender: localId } as Message);
    },
    broadcast: (message) => {
      for (const other of MEMBERS) {
        if (other === localId) continue;
        const handler = handlers.get(other);
        if (handler === undefined) continue;
        handler({ ...structuredClone(message), sender: localId } as Message);
      }
    },
    onMessage: (handler) => {
      handlers.set(localId, handler);
    },
  });

  const nodes: BroadcastNode[] = [];
  for (const member of MEMBERS) {
    nodes.push(
      new BroadcastNode({
        self: member,
        members: MEMBERS,
        transport: transportFor(member),
        deliver: (instance, value) => {
          deliveries.get(member)!.push({ instance, value });
        },
      }),
    );
  }

  const id = nodes[0].broadcast(color);
  for (const member of MEMBERS) {
    assert.deepEqual(deliveries.get(member), [{ instance: id, value: color }], member);
  }
  assert.equal(instanceId({ source: "a", seq: 0 }), id);
});
