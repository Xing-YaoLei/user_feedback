"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const engine = require("../app/engine.js");

const SAMPLE = path.resolve(__dirname, "..", "sample");
const BUDGET = 7 * 1024;

function loadRoll(name) {
  const roll = path.join(SAMPLE, name);
  const catalog = JSON.parse(fs.readFileSync(path.join(roll, "input.json"), "utf8"));
  const plansByPath = {};
  let bytes = fs.statSync(path.join(roll, "input.json")).size;
  for (const c of engine.campaignsForWindows(catalog)) {
    const full = path.join(roll, c.path);
    plansByPath[c.path] = JSON.parse(fs.readFileSync(full, "utf8"));
    bytes += fs.statSync(full).size;
  }
  return { catalog, plansByPath, bytes };
}

test("cold-start source bytes for both rolls stay within the 7 KiB body cap", () => {
  for (const name of ["A", "B"]) {
    const { bytes } = loadRoll(name);
    assert.ok(bytes <= BUDGET, `${name} 卷读取 ${bytes} B 超过 ${BUDGET} B`);
  }
  // exact measured values (uncompressed bodies, counted per response)
  assert.equal(loadRoll("A").bytes, 6262);
  assert.equal(loadRoll("B").bytes, 6261);
});

test("roll A reproduces the recorded prototype receipt exactly, with zero pairs", () => {
  const { catalog, plansByPath } = loadRoll("A");
  const { result } = engine.buildRun(catalog, plansByPath);
  const receipt = JSON.parse(
    fs.readFileSync(path.join(SAMPLE, "record-A", "receipt.json"), "utf8")
  ).result;
  assert.equal(result.length, 3);
  result.forEach((w, i) => {
    assert.deepEqual(w.calls, receipt[i].calls);
    assert.deepEqual(w.pairs, []);
  });
});

test("roll B applies the accepted reference-camera reschedules and produces one pair per window", () => {
  const { catalog, plansByPath } = loadRoll("B");
  const { result } = engine.buildRun(catalog, plansByPath);
  const expectedPairs = [
    [2075, "E00.0", 2075, "E04.0", 26580],
    [5405, "E00.2", 5405, "E04.1", 27040],
    [5700, "E00.4", 5700, "E04.2", 27150],
  ];
  result.forEach((w, i) => {
    assert.equal(w.pairs.length, 1);
    assert.deepEqual(w.pairs[0], expectedPairs[i]);
    // every pair is between science E00 and reference E04
    assert.equal(w.pairs[0][1].split(".")[0], catalog.science);
    assert.equal(w.pairs[0][3].split(".")[0], catalog.reference);
  });
});

test("roll B moved reference exposures keep original session minutes and scales", () => {
  const { catalog, plansByPath } = loadRoll("B");
  const { result } = engine.buildRun(catalog, plansByPath);
  const moved = result.flatMap((w) => w.calls).filter((c) => c[0] !== c[2]);
  assert.deepEqual(moved.map((c) => [c[1], c[0], c[2]]), [
    ["E04.0", 2075, 26580],
    ["E04.1", 5405, 27040],
    ["E04.2", 5700, 27150],
  ]);
  // scales are those of the ORIGINAL sessions (calibration at original local day, rule index)
  assert.deepEqual(moved.map((c) => c[3]), [1925, 2338, 5014]);
});

test("roll A ignored the unaccepted shift-4 sheet: no E04 calls inside windows", () => {
  const { catalog, plansByPath } = loadRoll("A");
  const { result } = engine.buildRun(catalog, plansByPath);
  const allCodes = result.flatMap((w) => w.calls.map((c) => c[1]));
  assert.ok(!allCodes.some((code) => code.startsWith("E04.")));
  const planA4 = plansByPath["shift/4.json"];
  assert.equal(planA4.accepted, false);
});

test("roll B E01.2 cancellation removes exactly that original session in window 2", () => {
  const { catalog, plansByPath } = loadRoll("B");
  const { result } = engine.buildRun(catalog, plansByPath);
  const w2 = result[1].calls.map((c) => c[1]);
  // E01.2 at original 5405 is cancelled; its late sibling at 5465 still appears
  assert.ok(!w2.includes("E01.2") || result[1].calls.every((c) => !(c[1] === "E01.2" && c[2] === 5405)));
  assert.ok(result[1].calls.some((c) => c[1] === "E01.2" && c[0] === 5465));
});

test("execution entries are sorted by actual minute, rule code, original minute", () => {
  for (const name of ["A", "B"]) {
    const { catalog, plansByPath } = loadRoll(name);
    const { result } = engine.buildRun(catalog, plansByPath);
    for (const w of result) {
      const keys = w.calls.map((c) => [c[0], c[1], c[2]]);
      const sorted = [...keys].sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]) || a[2] - b[2]);
      assert.deepEqual(keys, sorted);
    }
  }
});
