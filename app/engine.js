// Pure scheduling engine: turn campaigns + clock + windows into calls and pairs.
// All times are integer station-epoch UTC minutes.

"use strict";

// ---- clock helpers -------------------------------------------------------

// clock: [[startUtc, offsetMinutes], ...], first starts at -Infinity, last ends at +Infinity.
function offsetAt(clock, utc) {
  let off = clock[0][1];
  for (const [start, value] of clock) {
    if (utc >= start) off = value;
    else break;
  }
  return off;
}

function localAt(clock, utc) {
  return utc + offsetAt(clock, utc);
}

// Enumerate every UTC minute whose local time equals targetLocal, with its fold role.
// Returns array of {utc, fold: 'early'|'late'|'single'}.
function utcForLocal(clock, targetLocal) {
  const hits = [];
  for (let i = 0; i < clock.length - 1; i++) {
    const segStart = i === 0 ? -1e7 : clock[i][0];
    const segEnd = clock[i + 1][0];
    const off = clock[i][1];
    const candidate = targetLocal - off;
    if (candidate >= segStart && candidate < segEnd && localAt(clock, candidate) === targetLocal) {
      hits.push(candidate);
    }
  }
  if (hits.length === 0) return [];
  if (hits.length === 1) return [{ utc: hits[0], fold: "single" }];
  // sorted ascending; first occurrence is early, last is late
  return [
    { utc: hits[0], fold: "early" },
    { utc: hits[hits.length - 1], fold: "late" },
  ];
}

// ---- calibration ---------------------------------------------------------

function calibrationValue(plan, ruleIndex, localDay) {
  const idx =
    (localDay - plan.days[0] + ruleIndex + plan.calibration.length * 1000) %
    plan.calibration.length;
  return plan.calibration[idx];
}

// ---- per-plan raw occurrences (before exceptions) ------------------------

function planOccurrences(plan) {
  const out = [];
  plan.rules.forEach((rule, ruleIndex) => {
    for (let day = plan.days[0]; day <= plan.days[1]; day++) {
      const targetLocal = day * 1440 + rule.wall;
      for (const cand of utcForLocal(plan.clock, targetLocal)) {
        if (rule.fold !== "both" && cand.fold !== "single" && cand.fold !== rule.fold) {
          continue;
        }
        out.push({
          actual: cand.utc,
          code: rule.code,
          original: cand.utc,
          scale: calibrationValue(plan, ruleIndex, day),
        });
      }
    }
  });
  return out;
}

// ---- exceptions ----------------------------------------------------------

function applyExceptions(occurrences, plan) {
  if (!plan.accepted) return occurrences.map((o) => ({ ...o }));
  const kept = occurrences.map((o) => ({ ...o }));
  for (const [code, original, target] of plan.exceptions) {
    const i = kept.findIndex((o) => o.code === code && o.original === original);
    if (i < 0) continue; // exceptions name a unique session by rule code + original UTC
    if (target === null) {
      kept.splice(i, 1); // cancel this original session
    } else {
      kept[i].actual = target; // reschedule; original minute and scale are retained
    }
  }
  return kept;
}

// ---- campaign selection by extent ---------------------------------------

function campaignsForWindows(catalog) {
  return catalog.campaigns.filter((c) =>
    catalog.windows.some((w) => c.extent[0] < w[1] && c.extent[1] > w[0])
  );
}

// ---- full run ------------------------------------------------------------

function buildRun(catalog, plansByPath) {
  const windows = catalog.windows;
  const callsByWindow = windows.map(() => []);

  for (const campaign of campaignsForWindows(catalog)) {
    const plan = plansByPath[campaign.path];
    const raw = planOccurrences(plan);
    const calls = applyExceptions(raw, plan);
    for (const call of calls) {
      windows.forEach((w, i) => {
        if (call.actual >= w[0] && call.actual < w[1]) {
          callsByWindow[i].push(call);
        }
      });
    }
  }

  const result = windows.map((w, i) => {
    const calls = callsByWindow[i]
      .map((c) => [c.actual, c.code, c.original, c.scale])
      .sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]) || a[2] - b[2]);

    const sciPref = catalog.science;
    const refPref = catalog.reference;
    const cameraOf = (code) => code.split(".")[0];
    const sci = calls.filter((c) => cameraOf(c[1]) === sciPref);
    const ref = calls.filter((c) => cameraOf(c[1]) === refPref);
    const pairs = [];
    for (const s of sci) {
      for (const r of ref) {
        if (s[0] === r[0]) {
          pairs.push([s[0], s[1], s[2], r[1], r[2]]);
        }
      }
    }
    pairs.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]) || a[3].localeCompare(b[3]));
    return { window: w, calls, pairs };
  });

  return { result };
}

// Expose for both browser <script> global and Node require.
const engineApi = {
  offsetAt,
  localAt,
  utcForLocal,
  calibrationValue,
  planOccurrences,
  applyExceptions,
  campaignsForWindows,
  buildRun,
};
if (typeof module !== "undefined" && module.exports) {
  module.exports = engineApi;
}
if (typeof globalThis !== "undefined") {
  globalThis.engine = engineApi;
}
