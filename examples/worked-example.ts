import { pathToFileURL } from "node:url";

import { FakeAdapter, RenewalBatcher } from "../src/index.ts";

/**
 * Worked example from the brief, runnable with `npm run example`.
 *
 * A's window is [1,4], B's is [3,6], cap is 2. Because a batch formed at tick 1
 * would strand B, both are sent in one call at tick 4 — A is not "sent early"
 * just because it entered the queue first.
 */
export async function runWorkedExample(): Promise<string[]> {
  let now = 0;
  const adapter = new FakeAdapter(() => now);
  const batcher = new RenewalBatcher({ adapter, clock: () => now, cap: 2 });

  batcher.addSession({ id: "A", service: "svc", generation: 1, open: 1, close: 4 });
  batcher.addSession({ id: "B", service: "svc", generation: 1, open: 3, close: 6 });

  now = 1;
  const preview = batcher.plan();
  const lines: string[] = [];

  lines.push(`preview at tick 1: calls=${preview.calls}, missed=${preview.missed.length}`);
  for (const batch of preview.batches) {
    lines.push(
      `  ${batch.service}@${batch.at} window=[${batch.window.open},${batch.window.close}] ` +
        `members=${batch.members.map((m) => `${m.id}@${m.generation}`).join(",")}`,
    );
    lines.push(`    basis: ${batch.basis}`);
  }

  // Nothing is sendable yet: B opens at 3.
  const first = await batcher.execute();
  lines.push(
    `execute at tick 1: sent=${first.sent.length} deferred=${first.deferred.length} calls=${first.calls}`,
  );

  now = 4;
  const second = await batcher.execute();
  lines.push(
    `execute at tick 4: sent=${second.sent.length} calls=${second.calls} ` +
      `settlements=${second.sent
        .flatMap((s) => s.settlements)
        .map((s) => `${s.sessionId}:${s.status}`)
        .join(",")}`,
  );
  lines.push(...batcher.summary().map((line) => `  ${line}`));
  return lines;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runWorkedExample().then((lines) => {
    console.log(lines.join("\n"));
  });
}
