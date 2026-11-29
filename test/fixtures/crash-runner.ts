/**
 * Child process used by the crash test. It runs a real kernel, appends the
 * journal to the file given as argv[2], and hard-exits at the requested point:
 *
 *   node test/fixtures/crash-runner.ts /path/journal.jsonl reserved
 *   node test/fixtures/crash-runner.ts /path/journal.jsonl started
 *
 * The adapter never settles, so the process "dies" while a dispatch is in
 * flight. No teardown or flush happens: the exit is immediate.
 */
import { appendFileSync } from "node:fs";
import { createKernel } from "../../src/index.ts";

const [journalPath, crashPoint] = process.argv.slice(2);
if (!journalPath || (crashPoint !== "reserved" && crashPoint !== "started")) {
  process.stderr.write("usage: crash-runner <journal> <reserved|started>\n");
  process.exit(2);
}

const journal = (entry: unknown) => {
  appendFileSync(journalPath, `${JSON.stringify(entry)}\n`);
};

const kernel = createKernel({
  limits: { maxMessages: 100, maxCompositions: 10 },
  adapter: () => new Promise(() => {}),
  journal,
});

kernel.registerRule({ id: "join", requirements: { A: 2, B: 1 } });
kernel.addMessages([
  { id: "a1", correlationKey: "k", channel: "A" },
  { id: "b1", correlationKey: "k", channel: "B" },
  { id: "a2", correlationKey: "k", channel: "A" },
]);

if (crashPoint === "reserved") {
  // The reservation is committed and journaled, but the start microtask has not
  // run yet. Die right here.
  process.exit(17);
}

// Let the queued start microtask run (which journals `started` and invokes the
// never-settling adapter), then die mid-dispatch.
queueMicrotask(() => {
  queueMicrotask(() => process.exit(17));
});
