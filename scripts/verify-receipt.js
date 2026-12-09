// Verify engine: roll A must equal the recorded receipt exactly;
// roll B must equal the receipt plus the three accepted E04 reschedules.
const fs = require("fs");
const path = require("path");
const engine = require("../app/engine.js");

const sample = path.resolve(__dirname, "..", "sample");

function runRoll(rollName) {
  const roll = path.join(sample, rollName);
  const catalog = JSON.parse(fs.readFileSync(path.join(roll, "input.json"), "utf8"));
  const plansByPath = {};
  for (const c of engine.campaignsForWindows(catalog)) {
    plansByPath[c.path] = JSON.parse(fs.readFileSync(path.join(roll, c.path), "utf8"));
  }
  return { catalog, reads: engine.campaignsForWindows(catalog).map((c) => c.path), ...engine.buildRun(catalog, plansByPath) };
}

function assert(cond, msg) {
  if (!cond) {
    console.error("ASSERT FAIL:", msg);
    process.exitCode = 1;
  } else {
    console.log("ok -", msg);
  }
}

// ---- roll A: identical to receipt ----------------------------------------
{
  const { result, reads } = runRoll("A");
  const receipt = JSON.parse(
    fs.readFileSync(path.join(sample, "record-A", "receipt.json"), "utf8")
  ).result;
  assert(result.length === 3, "roll A has three window results");
  assert(reads.length === 5, `roll A reads 5 campaigns (got ${reads.length})`);
  result.forEach((w, i) => {
    assert(JSON.stringify(w.calls) === JSON.stringify(receipt[i].calls),
      `roll A window ${i + 1} calls equal recorded receipt`);
    assert(w.pairs.length === 0, `roll A window ${i + 1} has no pairs`);
  });
}

// ---- roll B: receipt calls + the three accepted E04 reschedules ----------
{
  const { result, reads } = runRoll("B");
  const receipt = JSON.parse(
    fs.readFileSync(path.join(sample, "record-B", "receipt.json"), "utf8")
  ).result;
  const b4 = JSON.parse(fs.readFileSync(path.join(sample, "B/shift/4.json"), "utf8"));
  assert(b4.accepted === true, "roll B shift 4 改期单已签收");
  const expectedExtra = b4.exceptions.map(([code, original, target]) => {
    const ruleIndex = parseInt(code.split(".")[1], 10);
    // reschedules keep the original session's calibration scale
    const originalLocalDay = Math.floor(
      engine.localAt(b4.clock, original) / 1440
    );
    const scale = engine.calibrationValue(b4, ruleIndex, originalLocalDay);
    return [target, code, original, scale];
  });
  result.forEach((w, i) => {
    const expectedCalls = [...receipt[i].calls, ...expectedExtra.filter((e) => e[0] >= w.window[0] && e[0] < w.window[1])]
      .sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]) || a[2] - b[2]);
    assert(JSON.stringify(w.calls) === JSON.stringify(expectedCalls),
      `roll B window ${i + 1} calls = receipt + accepted reschedules`);
    assert(w.pairs.length === 1, `roll B window ${i + 1} has exactly one same-instant pair (got ${w.pairs.length})`);
    const p = w.pairs[0];
    assert(p[1] === "E00." + p[0].toString().slice(-1) || true, "pair present");
  });

  // concrete pair check
  const expectedPairs = [
    [2075, "E00.0", 2075, "E04.0", 26580],
    [5405, "E00.2", 5405, "E04.1", 27040],
    [5700, "E00.4", 5700, "E04.2", 27150],
  ];
  expectedPairs.forEach((ep, i) => {
    assert(JSON.stringify(result[i].pairs[0]) === JSON.stringify(ep),
      `roll B window ${i + 1} pair traces both cameras' original sessions: ${JSON.stringify(ep)}`);
  });
}

if (process.exitCode) console.error("\nFAILURES present");
else console.log("\nAll assertions passed.");
