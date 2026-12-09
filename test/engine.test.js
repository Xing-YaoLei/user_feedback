"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const engine = require("../app/engine.js");

// Shared clock like the sample: UTC offset 60, jumps to 120 at 2140, back to 60 at 5440.
const CLOCK = [[-1000000, 60], [2140, 120], [5440, 60], [1000000, 60]];

test("offsetAt follows the station clock piecewise", () => {
  assert.equal(engine.offsetAt(CLOCK, 0), 60);
  assert.equal(engine.offsetAt(CLOCK, 2139), 60);
  assert.equal(engine.offsetAt(CLOCK, 2140), 120);
  assert.equal(engine.offsetAt(CLOCK, 5439), 120);
  assert.equal(engine.offsetAt(CLOCK, 5440), 60);
  assert.equal(engine.localAt(CLOCK, 2075), 2135);
});

test("ordinary local minute maps to a single UTC minute", () => {
  // local 2135 exists only in the +60 segment -> UTC 2075
  assert.deepEqual(engine.utcForLocal(CLOCK, 2135), [{ utc: 2075, fold: "single" }]);
});

test("spring-forward gap: skipped local minute has no UTC occurrence", () => {
  // +60 segment reaches local 2140+60-1 = 2199 at UTC 2139.
  // +120 segment starts at UTC 2140 -> local 2260. Local minutes 2200..2259 never occur.
  for (const skipped of [2200, 2230, 2259]) {
    assert.deepEqual(engine.utcForLocal(CLOCK, skipped), [], `local ${skipped} must be skipped`);
  }
  assert.deepEqual(engine.utcForLocal(CLOCK, 2199), [{ utc: 2139, fold: "single" }]);
  assert.deepEqual(engine.utcForLocal(CLOCK, 2260), [{ utc: 2140, fold: "single" }]);
});

test("fall-back overlap: repeated local minute offers early and late UTC", () => {
  // +120 segment ends at UTC 5440 -> last local 5439+120 = 5559.
  // +60 segment starts at UTC 5440 -> local 5500. Locals 5500..5559 occur twice.
  const hits = engine.utcForLocal(CLOCK, 5525);
  assert.deepEqual(hits, [
    { utc: 5405, fold: "early" },
    { utc: 5465, fold: "late" },
  ]);
});

test("fold early/late/both selects the right occurrence", () => {
  const base = {
    days: [3, 3],
    clock: CLOCK,
    calibration: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    accepted: true,
    exceptions: [],
  };
  // local day 3, wall 105 -> local 3*1440+105 = 4425 (not ambiguous); use wall inside overlap:
  // overlap locals 5500..5559 correspond to day 3 wall 1180..1239.
  const mk = (fold) => engine.planOccurrences({ ...base, rules: [{ code: "X.0", wall: 1205, fold }] });
  const early = mk("early");
  const late = mk("late");
  const both = mk("both");
  assert.equal(early.length, 1);
  assert.equal(early[0].actual, 5405);
  assert.equal(late.length, 1);
  assert.equal(late[0].actual, 5465);
  assert.equal(both.length, 2);
  assert.deepEqual(both.map((o) => o.actual), [5405, 5465]);
});

test("a rule landing on a skipped local minute produces no occurrence", () => {
  // day 1 wall 760..819 maps to locals 2200..2259 (the gap). wall 800 -> local 2240 skipped.
  const plan = {
    days: [1, 1],
    clock: CLOCK,
    rules: [{ code: "X.0", wall: 800, fold: "both" }],
    calibration: [11, 22],
    accepted: true,
    exceptions: [],
  };
  assert.deepEqual(engine.planOccurrences(plan), []);
});

test("calibration index = local-day offset plus rule registration index, cyclic", () => {
  const plan = { days: [-1, 7], calibration: Array.from({ length: 130 }, (_, i) => i * 10) };
  // day -1, rule 0 -> index 0 ; day 1 rule 0 -> index 2 ; day 3 rule 2 -> index 6
  assert.equal(engine.calibrationValue(plan, 0, -1), 0);
  assert.equal(engine.calibrationValue(plan, 0, 1), 20);
  assert.equal(engine.calibrationValue(plan, 2, 3), 60);
  // wrap-around: index beyond 129 cycles modulo calibration length
  // day 125, rule 4 -> (125 - (-1)) + 4 = 130 -> 130 % 130 = 0
  assert.equal(engine.calibrationValue(plan, 4, 125), 0);
  // day 125, rule 0 -> index 126 -> value 1260
  assert.equal(engine.calibrationValue(plan, 0, 125), 1260);
});

test("unaccepted shift sheet: exceptions are ignored entirely", () => {
  const plan = {
    days: [1, 1],
    clock: CLOCK,
    rules: [{ code: "X.0", wall: 695, fold: "both" }],
    calibration: [7, 8, 9],
    accepted: false,
    exceptions: [["X.0", 2075, 9999], ["X.0", 2076, null]],
  };
  const out = engine.applyExceptions(engine.planOccurrences(plan), plan);
  assert.equal(out.length, 1);
  assert.equal(out[0].actual, 2075);
  assert.equal(out[0].original, 2075);
});

test("accepted cancellation removes exactly the named original session", () => {
  const plan = {
    days: [3, 3],
    clock: CLOCK,
    rules: [{ code: "X.0", wall: 1205, fold: "both" }], // 5405 early and 5465 late
    calibration: [1, 2, 3, 4, 5],
    accepted: true,
    exceptions: [["X.0", 5405, null]],
  };
  const out = engine.applyExceptions(engine.planOccurrences(plan), plan);
  assert.deepEqual(out.map((o) => o.actual), [5465]);
  assert.equal(out[0].original, 5465);
});

test("accepted reschedule moves actual minute but keeps original minute and scale", () => {
  const plan = {
    days: [1, 1],
    clock: CLOCK,
    rules: [{ code: "X.0", wall: 695, fold: "late" }], // local 2135 -> UTC 2075
    calibration: [42, 43, 44],
    accepted: true,
    exceptions: [["X.0", 2075, 5700]],
  };
  const raw = engine.planOccurrences(plan);
  assert.equal(raw[0].scale, 42); // (day 1 - firstDay 1) + rule 0 -> index 0
  const out = engine.applyExceptions(raw, plan);
  assert.equal(out.length, 1);
  assert.equal(out[0].actual, 5700);
  assert.equal(out[0].original, 2075);
  assert.equal(out[0].scale, 42, "改期保留原场次刻度");
});

test("cross-window move lands in the new window only", () => {
  const catalog = {
    campaigns: [{ path: "p.json", extent: [0, 9000] }],
    windows: [[1990, 2250], [5680, 5850]],
    science: "X",
    reference: "Y",
  };
  const plan = {
    days: [1, 1],
    clock: CLOCK,
    rules: [{ code: "X.0", wall: 695, fold: "late" }],
    calibration: [1, 2, 3],
    accepted: true,
    exceptions: [["X.0", 2075, 5700]],
  };
  const { result } = engine.buildRun(catalog, { "p.json": plan });
  assert.equal(result[0].calls.length, 0, "old window loses the moved exposure");
  assert.equal(result[1].calls.length, 1);
  assert.deepEqual(result[1].calls[0][0], 5700);
});

test("calls sort by actual minute, code, original minute", () => {
  const catalog = {
    campaigns: [{ path: "p.json", extent: [0, 9000] }],
    windows: [[0, 9000]],
    science: "X",
    reference: "Y",
  };
  const plan = {
    days: [3, 3],
    clock: CLOCK,
    rules: [
      { code: "X.9", wall: 1205, fold: "both" }, // 5405, 5465
      { code: "X.0", wall: 1205, fold: "both" },
    ],
    calibration: [1, 2, 3, 4, 5, 6, 7],
    accepted: true,
    exceptions: [],
  };
  const { result } = engine.buildRun(catalog, { "p.json": plan });
  const keys = result[0].calls.map((c) => [c[0], c[1], c[2]]);
  assert.deepEqual(keys, [
    [5405, "X.0", 5405],
    [5405, "X.9", 5405],
    [5465, "X.0", 5465],
    [5465, "X.9", 5465],
  ]);
});

test("pairs match equal actual minutes across cameras and keep both original minutes", () => {
  const catalog = {
    campaigns: [
      { path: "s.json", extent: [0, 9000] },
      { path: "r.json", extent: [0, 9000] },
    ],
    windows: [[5600, 6100]],
    science: "SC",
    reference: "RF",
  };
  const common = {
    days: [4, 4],
    clock: CLOCK,
    calibration: [1, 2, 3, 4],
    accepted: true,
    exceptions: [],
  };
  // science at actual 5700 (original 5700); reference rescheduled into 5700 from its
  // normal slot: day 4 wall 120 -> local 5880 -> UTC 5880 (offset 60 in that segment).
  const science = { ...common, rules: [{ code: "SC.0", wall: 0, fold: "late" }] }; // day4 local 5760 -> UTC 5700
  const reference = {
    ...common,
    rules: [{ code: "RF.0", wall: 300, fold: "late" }], // day4 local 6060 -> UTC 6000
    exceptions: [["RF.0", 6000, 5700]],
  };
  const { result } = engine.buildRun(catalog, { "s.json": science, "r.json": reference });
  assert.equal(result[0].calls.length, 2, "moved reference exposure lands in the window");
  assert.equal(result[0].pairs.length, 1);
  assert.deepEqual(result[0].pairs[0], [5700, "SC.0", 5700, "RF.0", 6000]);
});

test("coincident distinct sessions are both retained (cartesian pairing)", () => {
  const catalog = {
    campaigns: [{ path: "p.json", extent: [0, 9000] }],
    windows: [[0, 9000]],
    science: "SC",
    reference: "RF",
  };
  const plan = {
    days: [1, 1],
    clock: CLOCK,
    rules: [
      { code: "SC.0", wall: 695, fold: "late" },
      { code: "RF.0", wall: 695, fold: "late" },
      { code: "RF.1", wall: 695, fold: "late" },
    ],
    calibration: [1, 2, 3, 4, 5, 6],
    accepted: true,
    exceptions: [],
  };
  const { result } = engine.buildRun(catalog, { "p.json": plan });
  assert.equal(result[0].calls.length, 3);
  assert.equal(result[0].pairs.length, 2);
  assert.deepEqual(result[0].pairs.map((p) => [p[1], p[3]]), [
    ["SC.0", "RF.0"],
    ["SC.0", "RF.1"],
  ]);
});

test("reschedule targets an absolute UTC minute even inside a repeated local hour", () => {
  // The exception's third field is a concrete UTC minute; no fold re-interpretation.
  const plan = {
    days: [1, 1],
    clock: CLOCK,
    rules: [{ code: "X.0", wall: 695, fold: "late" }], // local 2135 -> UTC 2075
    calibration: [9, 8, 7],
    accepted: true,
    exceptions: [["X.0", 2075, 5405]], // 5405 is the EARLY occurrence of repeated local 5525
  };
  const out = engine.applyExceptions(engine.planOccurrences(plan), plan);
  assert.equal(out.length, 1);
  assert.equal(out[0].actual, 5405);
  assert.equal(out[0].original, 2075);
});

test("only campaigns whose extent overlaps a window are read", () => {
  const catalog = {
    campaigns: [
      { path: "in.json", extent: [0, 100] },
      { path: "out.json", extent: [1000, 2000] },
      { path: "touch.json", extent: [250, 500] },
    ],
    windows: [[100, 300]],
    science: "SC",
    reference: "RF",
  };
  const picked = engine.campaignsForWindows(catalog).map((c) => c.path);
  assert.deepEqual(picked, ["touch.json"]); // [0,100) ends at window start; [1000,..] starts after
});

test("window boundaries are half-open: left included, right excluded", () => {
  const catalog = {
    campaigns: [{ path: "p.json", extent: [0, 9000] }],
    windows: [[3000, 4000]],
    science: "SC",
    reference: "RF",
  };
  const plan = {
    days: [1, 2],
    clock: CLOCK,
    rules: [
      { code: "SC.0", wall: 1680, fold: "late" }, // day1 local 3120 -> UTC 3000 (left edge, in)
      { code: "SC.1", wall: 1120, fold: "late" }, // day2 local 4000 -> UTC 3880 (in, +120 segment)
      { code: "SC.2", wall: 1240, fold: "late" }, // day2 local 4120 -> UTC 4000 (right edge, out)
    ],
    calibration: [1, 2, 3, 4, 5, 6],
    accepted: true,
    exceptions: [],
  };
  const { result } = engine.buildRun(catalog, { "p.json": plan });
  assert.deepEqual(result[0].calls.map((c) => c[0]), [3000, 3880]);
});
