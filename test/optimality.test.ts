import { test } from "node:test";
import assert from "node:assert/strict";
import { previewBatches } from "../src/planner.ts";

interface Interval {
  id: string;
  service: string;
  generation: number;
  open: number;
  close: number;
}

/**
 * Exhaustive reference: minimum number of common ticks needed to cover every
 * interval, with at most `cap` intervals per tick, on one service.
 */
function bruteMinimumCalls(intervals: Interval[], cap: number): number {
  const n = intervals.length;
  if (n === 0) return 0;
  const full = (1 << n) - 1;
  const memo = new Map<number, number>();

  function solve(mask: number): number {
    if (mask === 0) return 0;
    const cached = memo.get(mask);
    if (cached !== undefined) return cached;

    // Candidate ticks: only the close ticks of remaining intervals suffice.
    const candidates = new Set<number>();
    for (let i = 0; i < n; i++) if (mask & (1 << i)) candidates.add(intervals[i]!.close);

    let best = Infinity;
    for (const at of candidates) {
      const eligible: number[] = [];
      for (let i = 0; i < n; i++) {
        if (!(mask & (1 << i))) continue;
        const iv = intervals[i]!;
        if (iv.open <= at && iv.close >= at) eligible.push(i);
      }
      if (eligible.length === 0) continue;
      const take = Math.min(cap, eligible.length);

      // Try every subset of the eligible set of size `take`. Covering fewer than
      // `take` is never better: the extra intervals could always be added.
      const combos: number[][] = [];
      const build = (start: number, acc: number[]): void => {
        if (acc.length === take) {
          combos.push([...acc]);
          return;
        }
        for (let j = start; j < eligible.length; j++) {
          acc.push(eligible[j]!);
          build(j + 1, acc);
          acc.pop();
        }
      };
      build(0, []);

      for (const combo of combos) {
        let next = mask;
        for (const i of combo) next &= ~(1 << i);
        best = Math.min(best, 1 + solve(next));
      }
    }
    memo.set(mask, best);
    return best;
  }

  return solve(full);
}

function lcg(seed: number): () => number {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

test("fuzz: greedy call count equals the exhaustive optimum", () => {
  let cases = 0;
  for (let seed = 1; seed <= 1000; seed++) {
    const rand = lcg(seed);
    const n = 2 + Math.floor(rand() * 6);
    const cap = 1 + Math.floor(rand() * 4);
    const intervals: Interval[] = [];
    for (let i = 0; i < n; i++) {
      const open = Math.floor(rand() * 9);
      const close = open + Math.floor(rand() * 6);
      intervals.push({ id: `s${i}`, service: "svc", generation: 1, open, close });
    }
    const now = Math.min(...intervals.map((i) => i.open));
    const plan = previewBatches(intervals, { cap, now });
    const optimum = bruteMinimumCalls(intervals, cap);
    assert.equal(plan.calls, optimum, `seed=${seed} cap=${cap} intervals=${JSON.stringify(intervals.map((i) => [i.open, i.close]))}`);
    for (const batch of plan.batches) {
      assert.ok(batch.members.length <= cap);
      for (const m of batch.members) {
        assert.ok(batch.at >= m.open && batch.at <= m.close);
      }
    }
    cases++;
  }
  assert.equal(cases, 1000);
});

test("fuzz across two services plans each group independently", () => {
  for (let seed = 1; seed <= 120; seed++) {
    const rand = lcg(seed + 9000);
    const groups: Interval[] = [];
    for (let i = 0; i < 6; i++) {
      const open = Math.floor(rand() * 6);
      const close = open + Math.floor(rand() * 4);
      groups.push({
        id: `s${i}`,
        service: i % 2 === 0 ? "alpha" : "beta",
        generation: 1,
        open,
        close,
      });
    }
    const cap = 1 + Math.floor(rand() * 2);
    const now = 0;
    const plan = previewBatches(groups, { cap, now });
    const alpha = groups.filter((g) => g.service === "alpha");
    const beta = groups.filter((g) => g.service === "beta");
    const expected =
      bruteMinimumCalls(alpha, cap) + bruteMinimumCalls(beta, cap);
    assert.equal(plan.calls, expected, `seed=${seed} cap=${cap}`);
  }
});
