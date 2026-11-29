import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { recoverKernel } from "../src/index.ts";
import type { JournalEntry } from "../src/index.ts";

const runner = fileURLToPath(new URL("./fixtures/crash-runner.ts", import.meta.url));

/**
 * Runs the crash runner as a real child process with its own event loop. All
 * scratch data lives under a temporary directory inside the workspace.
 */
function runChild(
  journalPath: string,
  crashPoint: "reserved" | "started",
): Promise<{ code: number | null }> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [runner, journalPath, crashPoint],
      { cwd: fileURLToPath(new URL("..", import.meta.url)) },
      (error, _stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          reject(new Error(`child failed: ${stderr || error.message}`));
          return;
        }
        resolve({ code: typeof error?.code === "number" ? error.code : 0 });
      },
    );
  });
}

function readJournal(path: string): JournalEntry[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as JournalEntry);
}

/** All scratch data stays inside the workspace, under .tmp/. */
function scratchDir(): string {
  const root = fileURLToPath(new URL("../.tmp", import.meta.url));
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, "crash-"));
}

test("a real process crash after reservation is recovered without loss", async () => {
  const dir = scratchDir();
  try {
    const journalPath = join(dir, "reserved.jsonl");
    const { code } = await runChild(journalPath, "reserved");
    assert.equal(code, 17, "child should die at the requested crash point");

    const journal = readJournal(journalPath);
    assert.deepEqual(
      journal.map((entry) => entry.type),
      ["rule", "message", "message", "message", "reserved"],
    );

    const recovered = recoverKernel(journal, {
      limits: { maxMessages: 100, maxCompositions: 10 },
      adapter: () => ({ ok: true }),
    });
    assert.deepEqual(recovered.unresolved, []);
    assert.equal(recovered.interruptedReservations.length, 1);
    await recovered.kernel.whenIdle();
    // All three messages meet again and form the exact same group. Members are
    // emitted channel-sorted, so the A messages precede the B message.
    assert.deepEqual(
      recovered.kernel
        .allCompositions()
        .map((record) => record.composition.members.map((member) => member.message.id)),
      [["a1", "a2", "b1"]],
    );
    recovered.kernel.assertInvariants();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a real process crash after start withholds potentially side-effecting work", async () => {
  const dir = scratchDir();
  try {
    const journalPath = join(dir, "started.jsonl");
    const { code } = await runChild(journalPath, "started");
    assert.equal(code, 17);

    const journal = readJournal(journalPath);
    assert.deepEqual(
      journal.map((entry) => entry.type),
      ["rule", "message", "message", "message", "reserved", "started"],
    );

    const recovered = recoverKernel(journal, {
      limits: { maxMessages: 100, maxCompositions: 10 },
      adapter: () => ({ ok: true }),
    });
    assert.equal(recovered.interruptedReservations.length, 0);
    assert.equal(recovered.unresolved.length, 1);
    assert.deepEqual(recovered.unresolved[0]!.memberIds, ["a1", "a2", "b1"]);
    assert.equal(recovered.unresolved[0]!.retried, false);
    // Nothing is replayed onto the new kernel: no automatic redo.
    assert.deepEqual(recovered.restoredMessages, []);
    await recovered.kernel.whenIdle();
    assert.equal(recovered.kernel.allCompositions().length, 0);
    recovered.kernel.assertInvariants();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
