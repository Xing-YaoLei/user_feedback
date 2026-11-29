/**
 * Runnable end-to-end example.
 *
 * Scenario: an "orders" pipeline that needs 1 payment + 2 warehouse scans
 * before it can ship, plus a competing "audit" rule that wants any single
 * message. Shows a normal dispatch, a revocation before start, a failure, and
 * the decision trace that explains each step.
 *
 *   npm run demo
 */

import { createKernel } from "../src/index.ts";
import type { KernelEvent } from "../src/index.ts";

const log: string[] = [];
const adapterCalls: string[] = [];

const kernel = createKernel<{ shipped: string }>({
  limits: { maxMessages: 100, maxCompositions: 8 },
  adapter: async ({ composition }) => {
    const ids = composition.members.map((member) => member.message.id);
    adapterCalls.push(`${composition.rule.id}@v${composition.rule.revision}:${ids.join("+")}`);
    // Simulate work; the third call "fails" downstream.
    await new Promise((resolve) => setTimeout(resolve, 1));
    if (ids.includes("pay-fail")) throw new Error("payment declined");
    return { shipped: composition.id };
  },
  notify: (event: KernelEvent) => {
    if (event.type === "composition-reserved" && event.basis.kind === "reserved") {
      log.push(`reserved  ${event.basis.compositionId} members=${event.basis.memberIds.join(",")}`);
    }
    if (event.type === "composition-started") {
      log.push(`started   ${event.record.compositionId}`);
    }
    if (event.type === "composition-returned") {
      log.push(
        `returned  ${event.basis.compositionId} (${event.basis.reason}) -> ` +
          event.basis.members.map((member) => `${member.messageId}@${member.position}`).join(", "),
      );
    }
    if (event.type === "composition-failed") {
      log.push(
        `failed    ${event.failure.compositionId} rule=${event.failure.ruleId}@v${event.failure.revision} ` +
          `members=${event.failure.memberIds.join(",")} retried=${event.failure.retried}`,
      );
    }
  },
  beforeStart: (record) => {
    // Pretend an operator revokes the shipping rule while this dispatch sits in
    // the reservation queue, then immediately reinstates it.
    if (record.compositionId === "c2") {
      kernel.revokeRule("ship");
      kernel.registerRule({
        id: "ship",
        requirements: { payment: 1, warehouse: 2 },
      });
    }
  },
});

kernel.registerRule({ id: "ship", requirements: { payment: 1, warehouse: 2 } });

kernel.addMessages([
  { id: "w1", correlationKey: "order-7", channel: "warehouse" },
  { id: "pay-fail", correlationKey: "order-7", channel: "payment" },
  { id: "w2", correlationKey: "order-7", channel: "warehouse" },
]);

await kernel.whenIdle();

kernel.addMessages([
  { id: "pay-ok", correlationKey: "order-8", channel: "payment" },
  { id: "w3", correlationKey: "order-8", channel: "warehouse" },
  { id: "w4", correlationKey: "order-8", channel: "warehouse" },
]);

await kernel.whenIdle();

console.log("== events ==");
for (const line of log) console.log(line);

console.log("\n== adapter calls ==");
for (const call of adapterCalls) console.log(call);

console.log("\n== decisions ==");
for (const entry of kernel.traceEntries()) {
  if (entry.kind === "selection") {
    console.log(
      `select  ${entry.basis.ruleId}@v${entry.basis.revision} key=${entry.basis.correlationKey} ` +
        `chosen=${JSON.stringify(entry.basis.chosen)} reason=${entry.basis.reason}`,
    );
  } else if (entry.kind === "reserve" && entry.basis.kind === "reserved") {
    console.log(
      `reserve ${entry.basis.compositionId} seqs=${entry.basis.messageSeqs.join(",")}`,
    );
  } else if (entry.kind === "return") {
    console.log(
      `return  ${entry.basis.compositionId} reason=${entry.basis.reason} complete=${entry.basis.complete}`,
    );
  } else if (entry.kind === "failure") {
    console.log(
      `failure ${entry.failure.compositionId} reason=${entry.failure.reason} members=${entry.failure.memberIds.join(",")}`,
    );
  }
}

console.log("\n== usage ==");
console.log(kernel.usage());
