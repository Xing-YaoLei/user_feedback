# AI-20261211-N28 — 两个候选位置报了相同传播代价

## Problem

A 15,500-position axis carries some usable calibration stations. For every
position `i` we report the station `j` minimising

```
score(i, j) = costs[j] + (i - j)^2
```

over **usable** stations only, together with that minimum. On an exact tie the
**smaller station index** wins. Each position yields two numbers `[value, site]`,
so the full axis is 31,000 output items. The whole run must finish within
**1/20** of the provided same-machine baseline's time, single-threaded.

Sample (variant 0, seed 17): 96 items, fingerprint `14425762099890335918`,
preview `-520 5 -529 5 -536 5 -541 5 -566 27 -611 27`.

## Approach

Expanding the square rewrites the cost of station `j` at position `i` as a line
in `i`:

```
costs[j] + (i - j)^2  =  i^2  +  [ (-2j)·i + (j^2 + costs[j]) ]
```

The `i^2` term is common to every station at a given `i`, so the winner is the
line with the smallest value. Station indices are scanned in increasing `j`, so
the slopes `-2j` are **strictly decreasing**; the queried positions `i` are
**increasing** as well. That is exactly the monotone setting of the lower
envelope of lines — equivalently the 1-D squared-distance transform of
Felzenszwalb & Huttenlocher.

The hull is built in one pass over the usable stations and queried in one pass
over the axis, giving **O(n) time**. All arithmetic is exact `int64`
(`(i-j)^2 ≤ 15500² ≈ 2.4·10⁸`, `costs` are small integers), so there is no
floating-point rounding anywhere.

**Tie rule.** For hull neighbours `p < q` the switch position is defined as the
smallest integer `i` with `L_q(i) < L_p(i)`, i.e.

```
i > (A_q - A_p) / (2(q - p))     →   s(p, q) = floor_div(A_q - A_p, 2(q - p)) + 1
```

with a true floor (`floor_div` corrects C++ truncation toward zero for
negatives). Positions strictly before `s` keep `p`, so `i == crossing` keeps the
smaller index. Popping uses `s <= z[k]`, so a line that is never the *unique*
minimum is discarded rather than retained — this is what makes the smaller-index
tie-break fall out naturally.

## Files

| file             | role |
|------------------|------|
| `N28.cpp`        | provided baseline (kept verbatim; it is the timing and correctness reference) |
| `n28_fast.hpp`   | the O(n) solver (`n28::solve`) |
| `main_fast.cpp`  | same generator + bench harness + CLI as `N28.cpp`, calling `n28::solve` |
| `run_tests.py`   | local test entry point |

`main_fast.cpp` reproduces `N28.cpp`'s `Input`/`bench`/`make_work` and its CLI
(`variant seed repeats [values|all]`), so the two binaries are drop-in
comparable: same inputs, same output layout, same fingerprint hash, same timing
region (`work()` only, excluding generation).

## Verification

Run with the pinned interpreter:

```
/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python \
  -I run_tests.py
```

Four checks, exit 0 only if all pass:

1. **sample_replay** — variant 0 / seed 17 reproduces the 96 published items
   (count, fingerprint, 12-value preview) and agrees with `N28.cpp`.
2. **full_agreement** — reference vs optimized emit the identical value
   sequence (count + fingerprint + every element) for variants 0/1/2 over 60+
   seeds (189 cases at `--seeds 60`).
3. **brute_force** — an independent O(n²) Python oracle, transcribed literally
   from the prompt, compared element-by-element against `n28::solve` on 420
   cases: hand-built adversarial inputs (all-equal costs, mirror-symmetric
   arrays that tie exactly at a midpoint, tall barriers, endpoint-only usable
   stations, `valid[0]` invalid, empty input) plus randomized inputs heavy on
   duplicates and unusable stations.
4. **budget** — medians of the two binaries on the 15,500-point axis; the
   optimized median must be ≤ 1/20 of the reference median.

`--seeds N` and `--timing-repeats N` adjust coverage.

### Actual measured results

| check            | result |
|------------------|--------|
| sample_replay    | 96 items, fp `14425762099890335918`, preview exact, matches reference |
| full_agreement   | 189/189 cases, all value sequences identical to `N28.cpp` |
| brute_force      | 420/420 cases match the independent oracle |
| budget (kind 1)  | ref 86.2 ms, fast 0.119 ms → ratio **0.00137** (727×), budget 0.05 |
| budget (kind 2)  | ref 76.3 ms, fast 0.071 ms → ratio **0.00093** (1071×), budget 0.05 |

Additional out-of-tree differential fuzzing (not part of the deliverable):
72 adversarial cases up to n=257 (including costs near ±1·10¹²) and 40
large-array cases up to n=4000 (varied sparsity and cost structure) — all
matched the oracle, 0 mismatches.

### Environment / timing protocol

- `/usr/bin/clang++ -std=c++17 -O2`, single-threaded.
- Timing comes from inside each binary: `make_work` builds the arrays once, then
  `work()` is timed. Inputs are already resident in memory; preparation and
  result assembly are inside the timed region; generation is outside. The
  reported figure is the median of the repeats.
- Budget headroom is ~35–50× beyond the requirement, so the result is robust to
  machine noise.

## Notes

- **Empty input** (no usable station anywhere) is unreachable through the
  generator (`valid[0]` is always forced to 1) but is still handled: it emits
  `[i64::max, -1]` per position, matching `N28.cpp`, whose running minimum stays
  at `std::numeric_limits<i64>::max()` and never updates.
- **Exact ties** are decided by the `floor + 1` crossing rule and the `s <= z[k]`
  pop condition; no epsilon or floating point is involved.
- The provided `N28.cpp` is left byte-for-byte unchanged so it remains a valid
  timing baseline.
