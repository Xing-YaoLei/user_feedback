/**
 * End-to-end demo: a small simulated mesh where one node is slow and busy.
 *
 * Run with: npm run demo
 *
 * It prints each selection's two candidates, their scores, the integer draws,
 * and which instance the issued token belongs to, then walks through a late
 * sample, a weight shock and a stale report from a restarted generation.
 */
import { TwoChoiceRouter, createSeededRandomSource } from "../src/index.ts";
import type { AttemptOutcome, AttemptToken } from "../src/index.ts";

const DECAY = 20;

interface Pending {
  token: AttemptToken;
  endpointId: string;
  latency: number;
  completedAt: number;
  reportAt: number;
  fail: boolean;
}

const router = new TwoChoiceRouter({
  random: createSeededRandomSource("demo"),
  decayConstant: DECAY,
  baselineLatency: 5,
});

router.addEndpoint({ id: "node-a", weight: 2, generation: 1 }, 0);
router.addEndpoint({ id: "node-b", weight: 2, generation: 1 }, 0);
router.addEndpoint({ id: "node-c", weight: 1, generation: 1 }, 0);

const pending: Pending[] = [];

function settleDue(at: number): void {
  pending.sort((a, b) => a.reportAt - b.reportAt);
  while (pending.length > 0 && pending[0]!.reportAt <= at) {
    const head = pending.shift()!;
    const outcome: AttemptOutcome = head.fail
      ? { status: "failure" }
      : { status: "success", latency: head.latency, completedAt: head.completedAt };
    const result = router.settle(head.token, outcome, at);
    const late = at - head.completedAt;
    console.log(
      `    settle ${head.fail ? "FAILURE" : `success ${head.latency}ms`} ` +
        `on ${head.token.endpointId}#${head.token.generation}` +
        (result.stale ? " -> stale, ignored" : "") +
        (late > 0 ? ` (reported ${late}ms late)` : ""),
    );
  }
}

function printDecision(label: string, at: number, decision: ReturnType<TwoChoiceRouter["select"]>): void {
  const pairs = decision.candidates
    .map(
      (c, i) =>
        `${i === 0 ? "draw0" : "draw1"} ${c.endpointId}#${c.generation} ` +
        `w=${c.weight} inflight=${c.inflight} ` +
        `peak=${c.peak.value.toFixed(2)} score=${c.score.toFixed(3)}`,
    )
    .join("\n            ");
  console.log(
    `\n[${label}] t=${at}\n` +
      `  totalWeight=${decision.totalWeight} draws=` +
      decision.draws.map((d) => `${d.value}<${d.bound}`).join(" ") +
      `\n            ${pairs}\n` +
      `  => ${decision.selected.endpointId}#${decision.selected.generation} ` +
      `(${decision.reason}), attempt #${decision.token.attemptId} ` +
      `instanceSeq=${decision.token.instanceSeq}`,
  );
}

/** Select once, scheduling the adapter's healthy/softly-slow outcome. */
function step(label: string, at: number, slow = false): void {
  settleDue(at);
  const decision = router.select(at);
  printDecision(label, at, decision);
  const latency = decision.selected.endpointId === "node-b" || slow ? 60 : 12;
  pending.push({
    token: decision.token,
    endpointId: decision.selected.endpointId,
    latency,
    completedAt: at + latency,
    reportAt: at + latency + 1,
    fail: false,
  });
}

/** Keep selecting (releasing the other candidate) until `id` wins. */
function selectFor(id: string, at: number): ReturnType<TwoChoiceRouter["select"]> {
  for (;;) {
    const decision = router.select(at);
    if (decision.selected.endpointId === id) return decision;
    router.settle(decision.token, { status: "failure" }, at);
  }
}

step("fresh mesh", 0);
step("first samples land", 30);
step("node-b is visibly slow", 60);

settleDue(90);
router.setEndpointWeight("node-c", 8, 90);
console.log("\n[weight shock] node-c weight 1 -> 8 at t=90");
step("next snapshot sees the shock", 90);

// Late sample on node-c: finished at t=139, but the adapter only reports at
// t=180. It must contribute 300 * exp(-(180-139)/20), not a fresh 300.
settleDue(140);
const late = selectFor("node-c", 140);
const latePeakBefore = router.inspect(140).find((s) => s.id === "node-c")!.peak.value;
router.settle(
  late.token,
  { status: "success", latency: 300, completedAt: 139 },
  180,
);
console.log(
  `\n[late sample] node-c#${late.token.generation} finished at t=139, ` +
    `reported at t=180 with 300ms\n` +
    `  node-c peak t=140: ${latePeakBefore.toFixed(2)} -> ` +
    `t=180: ${router.inspect(180).find((s) => s.id === "node-c")!.peak.value.toFixed(2)} ` +
    `(would be 300 if credited at report time)`,
);

// Stale report: pick an attempt on node-a, restart node-a, then report it.
settleDue(200);
const beforeRestart = selectFor("node-a", 200);
printDecision("attempt in flight on node-a", 200, beforeRestart);
router.upsertEndpoint({ id: "node-a", weight: 2, generation: 2 }, 200);
console.log(
  `\n[restart] node-a generation 1 -> 2 while attempt ` +
    `#${beforeRestart.token.attemptId} is still in flight`,
);
const stale = router.settle(
  beforeRestart.token,
  { status: "success", latency: 500, completedAt: 200 },
  205,
);
console.log(
  `  report of node-a#${beforeRestart.token.generation}: ` +
    `stale=${stale.stale} sampleRecorded=${stale.sampleRecorded}; ` +
    `node-a#2 stays at survival baseline ` +
    `${router.inspect(205).find((s) => s.id === "node-a")!.peak.value.toFixed(2)}`,
);

step("final selection", 205);

console.log("\nFinal endpoint state:");
for (const status of router.inspect(205)) {
  console.log(
    `  ${status.id}#${status.generation} weight=${status.weight} ` +
      `inflight=${status.inflight} peak=${status.peak.value.toFixed(2)} ` +
      `score=${status.score.toFixed(3)}`,
  );
}
console.log(`Pending attempts still holding occupancy: ${router.pendingAttempts().length}`);
