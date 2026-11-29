/**
 * CLI behaviour: exit codes, report content, and a malformed-input path.
 * Uses only local synthetic example files; no external services.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(here, "..");
const cli = resolve(root, "src/cli.ts");

function run(args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("both properties hold: exit 0 with a complete-coverage report", () => {
  const result = run(["examples/safe-multidomain.json"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /INTERSECTION SAFETY: HOLDS/);
  assert.match(result.stdout, /POST-FAILURE AVAILABILITY: HOLDS/);
  assert.match(result.stdout, /complete: true/);
});

test("a violation: exit 1 and a recomputable witness", () => {
  const result = run(["examples/unsafe-classic.json"]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /INTERSECTION SAFETY: VIOLATED/);
  assert.match(result.stdout, /surviving there : \{\}/);
  assert.match(result.stdout, /failed replica union : \{A\}/);
});

test("a budget stop: exit 2 with undetermined", () => {
  const result = run(["examples/safe-multidomain.json", "--max-failure-sets", "1"]);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /UNPROVEN: budget exhausted/);
});

test("malformed input: exit 3 with a clear message", () => {
  const dir = mkdtempSync(join(tmpdir(), "quorum-cli-"));
  try {
    const badPath = join(dir, "bad.json");
    writeFileSync(
      badPath,
      JSON.stringify({
        replicas: ["A"],
        faultDomains: { A: "A" },
        readWeights: { A: -1 },
        writeWeights: { A: 1 },
        readPolicy: { minWeight: 1, minDomains: 1 },
        writePolicy: { minWeight: 1, minDomains: 1 },
        faultBudget: { maxDomains: 0, maxOtherReplicas: 0 },
      }),
    );
    const result = run([badPath]);
    assert.equal(result.status, 3);
    assert.match(result.stderr, /readWeights\["A"\] must be non-negative/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing argument: exit 3 with usage text", () => {
  const result = run([]);
  assert.equal(result.status, 3);
  assert.match(result.stderr, /a world JSON file path is required/);
});
