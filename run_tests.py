"""Local test entry point for AI-20261211-S28.

Run with the pinned interpreter (single-threaded environment):

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python run_tests.py

What is checked
---------------
1. Public sample: replaying ``S28.fixture(seed=17, tier=0)`` (n=12) reproduces
   the shipped preview ``0.013671875`` bit-for-bit and the shipped ``S28.py``
   CLI prints the same value.
2. The actual prompt case: 22 magnitudes from ``S28.fixture(seed=17, tier=1)``
   (three zero magnitudes, observed total 89) matches the shipped reference
   ``S28.ref()`` bit-for-bit; the exact qualifying count is 79568 / 2**22.
3. A 120-case replay sweep (seeds 1..60 x tiers 0/1) is bit-identical to the
   shipped NumPy enumeration reference.
4. Independent oracles:
   - ``itertools.product`` exhaustive sign enumeration on hundreds of small
     random / edge cases (zeros included), comparing exact counts and float
     bits;
   - meet-in-the-middle exact counting on full n=22 crafted/adversarial arrays
     (including all-zero and zero-heavy cases);
   - a local copy of the shipped ``S28.ref`` NumPy doubling enumeration on
     crafted n=22 arrays.
5. Prompt semantics pinned by hand-computed cases: equality at the threshold
   counts (``>=``), negative observed totals use ``abs``, and every zero
   magnitude contributes BOTH sign outcomes to the 2**n sample space (the
   title's trap: a compressed DP that counts a zero once under-reports).
6. Performance: paired single-thread median timings with inputs resident
   (including preparation and result assembly).  The solution must take at
   most 1/5 of the shipped baseline's time (speedup >= 5); the measured margin
   is printed.  Cross-process CLI medians and peak RSS readings are recorded
   as resource evidence.

The script exits 0 only when every check passes.  A machine-readable report is
written next to this file as ``run_tests_report.json``.
"""

from __future__ import annotations

import itertools
import json
import os
import platform
import resource
import struct
import subprocess
import sys
from bisect import bisect_left, bisect_right
from statistics import median
from time import perf_counter_ns

# The task fixes single-threaded execution.  Pin every native pool BEFORE
# NumPy is imported anywhere (S28 imports NumPy/SciPy; solution itself is
# stdlib-only for the solver path).
for _v in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
           "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
    os.environ.setdefault(_v, "1")

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import numpy as np  # noqa: E402

import solution  # noqa: E402
import S28  # noqa: E402

REQUIRED_SPEEDUP = 5.0  # prompt: solution time <= baseline / 5
TARGET_SEED = 17
TARGET_TIER = 1
PUBLIC_SAMPLE = 0.013671875
TARGET_VALUE = 0.018970489501953125
TARGET_COUNT = 79568

checks: list[tuple[str, bool, str]] = []
report: dict = {"checks": [], "timing": {}, "environment": {}}


def check(name: str, ok: bool, detail: str = "") -> bool:
    checks.append((name, bool(ok), detail))
    report["checks"].append({"name": name, "ok": bool(ok), "detail": detail})
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  — {detail}" if detail else ""))
    return bool(ok)


def bits64(x: float) -> str:
    return struct.pack("<d", float(x)).hex()


def timed_median(fn, repeats: int):
    readings = []
    out = None
    for _ in range(repeats):
        start = perf_counter_ns()
        out = fn()
        readings.append((perf_counter_ns() - start) / 1e6)
    return out, median(readings), readings


# ---------------------------------------------------------------------------
# Independent oracles
# ---------------------------------------------------------------------------

def brute_force_oracle(a, observed):
    """Exhaustive enumeration of all 2**n sign vectors (independent code path).

    Zero magnitudes keep producing distinct product tuples, exactly as the
    prompt requires.  Returns (count, n, probability-as-reference-float).
    """
    mags = [abs(int(x)) for x in a]
    n = len(mags)
    t = abs(int(observed))
    count = 0
    for signs in itertools.product((1, -1), repeat=n):
        total = 0
        for s, x in zip(signs, mags):
            total += s * x
        if abs(total) >= t:
            count += 1
    return count, n, count / (1 << n)


def mitm_count(a, observed):
    """Meet-in-the-middle exact count over all 2**n sign assignments.

    Half-sum lists are built by pure-Python branching, so zero entries retain
    their duplicated multiplicity.  Pair counts are obtained with sorted
    halves and bisect (an algorithm independent of the subset DP and of the
    NumPy doubling reference).
    """
    mags = [abs(int(x)) for x in a]
    n = len(mags)
    t = abs(int(observed))
    mid = n // 2

    def signed_sums(weights):
        sums = [0]
        for x in weights:
            sums = [s + x for s in sums] + [s - x for s in sums]
        return sums

    left = signed_sums(mags[:mid])
    right = sorted(signed_sums(mags[mid:]))
    total_pairs = len(left) * len(right)  # = 2**n, duplicated zeros included
    if t == 0:
        # |y| >= 0 is every pair; the two tail inequalities coincide at the
        # boundary and must not be added as disjoint sets.
        return total_pairs, n, total_pairs / (1 << n)
    count = 0
    for lv in left:
        # |lv + r| >= t  <=>  r >= t - lv  or  r <= -t - lv.
        # For t > 0 the two regions are disjoint.
        count += len(right) - bisect_left(right, t - lv)
        count += bisect_right(right, -t - lv)
    return count, n, count / (1 << n)


def numpy_doubling_reference(a, observed):
    """Faithful local copy of S28.fixture's ref() enumeration."""
    vals = np.array([0], dtype=np.int64)
    for x in a:
        vals = np.r_[vals + int(x), vals - int(x)]
    return [np.count_nonzero(np.abs(vals) >= abs(int(observed))) / 2 ** len(a)]


# ---------------------------------------------------------------------------
# Test sections
# ---------------------------------------------------------------------------

def test_public_sample() -> None:
    state, ref = S28.fixture(np.random.default_rng(TARGET_SEED), 0)
    a, observed = state["a"], state["observed"]
    got = solution.exact_pvalue(a, observed)
    want = ref()[0]
    q = json.loads(open(os.path.join(HERE, "question.json"), encoding="utf-8").read())
    preview = q["随题样例"]["结果预览"][0]
    check("public preview value from question.json is 0.013671875",
          preview == PUBLIC_SAMPLE, f"preview={preview!r}")
    check("tier0 seed17 solution equals shipped preview exactly",
          got == PUBLIC_SAMPLE and bits64(got) == bits64(PUBLIC_SAMPLE),
          f"got={got!r} bits={bits64(got)}")
    check("tier0 seed17 bit-identical to S28.ref",
          bits64(got) == bits64(want), f"solution={got!r} ref={want!r}")

    # End-to-end check of the shipped CLI that prints the public sample.
    proc = subprocess.run(
        [sys.executable, "-I", os.path.join(HERE, "S28.py"), "0", "17", "--all"],
        cwd=HERE, capture_output=True, text=True, timeout=120,
    )
    cli_ok = proc.returncode == 0
    cli_val = None
    try:
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        cli_val = payload["values"][0]
        cli_ok = cli_ok and cli_val == PUBLIC_SAMPLE
    except Exception as exc:  # pragma: no cover - diagnostics
        cli_ok = False
        detail = f"parse error: {exc}; stderr={proc.stderr[-300:]!r}"
    else:
        detail = f"cli value={cli_val!r}"
    check("shipped S28.py CLI tier0 seed17 prints the sample", cli_ok, detail)


def test_target_case() -> None:
    state, ref = S28.fixture(np.random.default_rng(TARGET_SEED), TARGET_TIER)
    a, observed, n = state["a"], state["observed"], state["n"]
    zeros = int(np.count_nonzero(np.asarray(a) == 0))
    count, n_ret = solution.qualifying_count(a, observed)
    got = solution.exact_pvalue(a, observed)
    want = ref()[0]

    check("target fixture is the 22-pair prompt case with 3 zero magnitudes",
          n == 22 and n_ret == 22 and zeros == 3 and observed == 89,
          f"n={n}, zeros={zeros}, observed={observed}, sum={int(np.sum(a))}")
    check("target exact qualifying count is 79568 (9946 nonzero subsets x 2^3)",
          count == TARGET_COUNT == (TARGET_COUNT >> zeros) << zeros,
          f"count={count}")
    check("target probability equals the calibrated standard result",
          got == TARGET_VALUE, f"got={got!r}")
    check("target probability bit-identical to shipped S28.ref",
          bits64(got) == bits64(want), f"solution={got!r} ({bits64(got)}) "
                                      f"ref={want!r} ({bits64(want)})")

    c_mitm, _, p_mitm = mitm_count(a, observed)
    check("target count independently reproduced by meet-in-the-middle oracle",
          c_mitm == TARGET_COUNT and bits64(p_mitm) == bits64(got),
          f"mitm_count={c_mitm}, mitm_p={p_mitm!r}")

    c_np = int(numpy_doubling_reference(a, observed)[0] * (1 << n))
    check("target count reproduced by independent NumPy doubling copy",
          c_np == TARGET_COUNT, f"numpy_count={c_np}")


def test_seed_sweep() -> None:
    mismatches = []
    checked = 0
    for seed in range(1, 61):
        for tier in (0, 1):
            state, ref = S28.fixture(np.random.default_rng(seed), tier)
            got = solution.exact_pvalue(state["a"], state["observed"])
            want = ref()[0]
            checked += 1
            if bits64(got) != bits64(want):
                mismatches.append((seed, tier, got, want))
    check(f"seed sweep seeds1..60 x tiers0/1 ({checked} cases) bit-identical to S28.ref",
          not mismatches, f"mismatches={mismatches[:3]}")

    # A few tier=2 invocations (same n=22 branch in the shipped fixture).
    mism2 = []
    for seed in (17, 23, 99):
        state, ref = S28.fixture(np.random.default_rng(seed), 2)
        if bits64(solution.exact_pvalue(state["a"], state["observed"])) != bits64(ref()[0]):
            mism2.append(seed)
    check("tier=2 replay cases bit-identical", not mism2, f"mismatches={mism2}")


def test_zero_and_boundary_semantics() -> None:
    # Hand-computed cases that isolate the zero-sign multiplicity trap and the
    # inclusive equality rule.  Expected counts are derived by explicit
    # enumeration semantics and cross-checked with the brute-force oracle.
    hand = [
        # (a, observed, expected_count, expected_p, note)
        ([0, 0, 1, 2], 2, 8, 0.5,
         "two zero pairs x two extreme sign combos qualify at T=2"),
        ([0, 3], 3, 4, 1.0,
         "zero sign duplicates; both signs of 3 reach |sum|=3"),
        ([0] * 22, 0, 1 << 22, 1.0,
         "all-zero 22 pairs: all 2^22 sign vectors satisfy |0|>=0"),
        ([0, 0, 0], 0, 8, 1.0, "all-zero n=3"),
        ([1, 2], 3, 2, 0.5, "equality at observed total 3 is included"),
        ([1, 2], -3, 2, 0.5, "negative observed uses absolute threshold"),
        ([1, 2], 4, 0, 0.0, "threshold above total magnitude -> no outcome"),
        ([1, 1, 1], 3, 2, 0.25, "all same magnitudes, observed=3 (all aligned)"),
        ([], 0, 1, 1.0, "empty input: single empty sign vector"),
    ]
    for a, obs, exp_c, exp_p, note in hand:
        c, n = solution.qualifying_count(a, obs)
        p = solution.exact_pvalue(a, obs)
        bc, bn, bp = brute_force_oracle(a, obs)
        ok = (c == exp_c == bc and n == len(a)
              and p == exp_p and bits64(p) == bits64(bp))
        check(f"hand case {a} obs={obs}: {note}", ok,
              f"dp_count={c}, brute_count={bc}, p={p!r}, expected_c={exp_c}, expected_p={exp_p!r}")

    # The exact trap from the title: a compressor that counts each zero once
    # and still divides by 2**n would return count/2**n with the zero factor
    # missing; assert our count carries the full 2**z multiplicity.
    a = [0, 0, 1, 2]
    c, n = solution.qualifying_count(a, 2)
    z = sum(1 for x in a if x == 0)
    c_nonzero, n_nonzero = solution.qualifying_count([x for x in a if x], 2)
    # The title's undercount bug: count the nonzero coordinates once but keep
    # the full 2**n denominator (i.e. drop the zero multiplicity factor).
    p_undercount = c_nonzero / (1 << n)
    check("zero multiplicity factor 2^z is present in the reported count",
          c == c_nonzero * (1 << z) == 8 and n_nonzero == 2
          and bits64(solution.exact_pvalue(a, 2)) == bits64(0.5),
          f"c={c}, nonzero_subset_count={c_nonzero}, z={z}, "
          f"naive_undercount_p={p_undercount!r} (correct p=0.5)")


def test_random_small_against_brute_force() -> None:
    rng = np.random.default_rng(20261212)
    total = 0
    for case_i in range(240):
        n = int(rng.integers(0, 11))
        a = [int(x) for x in rng.integers(0, 6, n)]
        if case_i % 2 == 0 and n:
            # Observed total produced by a random sign flip of the magnitudes,
            # exactly like S28.fixture's generator.
            signs = rng.choice(np.array([-1, 1], dtype=np.int64), size=n)
            observed = int(np.sum(np.asarray(a) * signs))
        else:
            s = sum(a)
            observed = int(rng.integers(-(s + 2), s + 3)) if s else 0
        c, n_ret = solution.qualifying_count(a, observed)
        p = solution.exact_pvalue(a, observed)
        bc, bn, bp = brute_force_oracle(a, observed)
        total += 1
        if not (c == bc and n_ret == bn and bits64(p) == bits64(bp)):
            check(f"random small case #{case_i} matches brute force", False,
                  f"a={a}, obs={observed}, dp=({c},{p!r}), brute=({bc},{bp!r})")
            return
    check(f"{total} random small cases (n<=10, zeros frequent) match exhaustive "
          "itertools oracle in count and float bits", True, f"cases={total}")


def test_crafted_n22_against_independent_oracles() -> None:
    crafted = [
        [0] * 22,
        [0] * 21 + [16],
        [0] * 11 + list(range(1, 12)),
        [16] * 22,
        [1] * 22,
        [12, 14, 1, 2, 7, 9, 12, 6, 0, 3, 7, 6, 15, 7, 10, 10, 1, 12, 0, 0, 9, 4],
        [int(x) for x in np.random.default_rng(7).integers(0, 17, 22)],
        [int(x) for x in np.random.default_rng(99).integers(0, 17, 22)],
    ]
    obs_choices = [0, 1, 22, 89, 147, 100, -89]
    failures = []
    cases = 0
    for a in crafted:
        s = sum(a)
        for obs in obs_choices:
            obs = max(-s, min(s, obs)) if s else 0
            got_p = solution.exact_pvalue(a, obs)
            ref_p = numpy_doubling_reference(a, obs)[0]
            mitm_c, _, mitm_p = mitm_count(a, obs)
            dp_c, n = solution.qualifying_count(a, obs)
            cases += 1
            if bits64(got_p) != bits64(ref_p) or bits64(got_p) != bits64(mitm_p) or dp_c != mitm_c:
                failures.append((a[:6], obs, got_p, ref_p, mitm_p, dp_c, mitm_c))
    check(f"{cases} crafted n=22 cases match NumPy reference and MITM oracle",
          not failures, f"failures={failures[:2]}")


def test_large_integer_fallback() -> None:
    """Out-of-domain but valid integer readings must stay exact (sparse DP)."""
    cases = [
        ([10 ** 12] * 22, 10 ** 12),
        ([0, 0, 0] + [10 ** 15] * 19, 10 ** 15),
        ([10 ** 12, 2 * 10 ** 12, 4 * 10 ** 12, 0, 0], 4 * 10 ** 12),
        ([10 ** 15, 10 ** 15 + 1, 10 ** 15 + 2, 10 ** 15 + 3], 10 ** 15 + 2),
        ([1 << k for k in range(22)], (1 << 21)),  # S=2^22-1: dense table
    ]
    failures = []
    for a, obs in cases:
        c, n = solution.qualifying_count(a, obs)
        p = solution.exact_pvalue(a, obs)
        cm, _, pm = mitm_count(a, obs)
        rn = numpy_doubling_reference(a, obs)[0]  # int64-safe for these values
        if not (c == cm and bits64(p) == bits64(pm) and bits64(p) == bits64(rn)):
            failures.append((a[:4], obs, c, cm, p, pm, rn))
    check("large-integer / sparse-DP cases match MITM and NumPy references",
          not failures, f"cases={len(cases)}, failures={failures[:2]}")


def test_performance_gate() -> None:
    state, ref = S28.fixture(np.random.default_rng(TARGET_SEED), TARGET_TIER)
    a, observed = state["a"], state["observed"]

    base_fn = ref  # the exact shipped timed callable (input already resident)
    sol_fn = lambda: solution.pvalue_result(a, observed)  # noqa: E731

    # Warm up both so first-allocation / import-lazy effects are excluded.
    base_fn()
    sol_fn()

    _, base_ms, base_readings = timed_median(base_fn, repeats=15)
    _, sol_ms, sol_readings = timed_median(sol_fn, repeats=201)
    speedup = base_ms / sol_ms if sol_ms > 0 else float("inf")
    report["timing"]["in_process"] = {
        "baseline_S28_ref_ms_median": base_ms,
        "baseline_repeats": 15,
        "baseline_readings_ms": base_readings,
        "solution_ms_median": sol_ms,
        "solution_repeats": 201,
        "solution_readings_ms_sample": sol_readings[:21],
        "speedup": speedup,
        "required_speedup": REQUIRED_SPEEDUP,
        "rule": "solution_median_ms <= baseline_median_ms / 5",
    }
    check(f"22-pair median time <= baseline/5 (speedup >= {REQUIRED_SPEEDUP:g}x)",
          speedup >= REQUIRED_SPEEDUP,
          f"baseline={base_ms:.4f} ms, solution={sol_ms:.5f} ms, "
          f"speedup={speedup:.1f}x (need >= {REQUIRED_SPEEDUP:g}x)")

    # Cross-process evidence: the shipped CLI and the solution CLI each report
    # their own internal repeated-run median (same methodology as S28.summarize).
    def cli_median(script: str, repeats: int):
        proc = subprocess.run(
            [sys.executable, "-I", os.path.join(HERE, script), "1", "17",
             "--repeats", str(repeats)],
            cwd=HERE, capture_output=True, text=True, timeout=240,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"{script} failed: {proc.stderr[-500:]}")
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        key = "reference_ms" if "reference_ms" in payload else "solution_ms"
        return payload[key], payload["values"][0]

    try:
        base_cli_ms, base_cli_val = cli_median("S28.py", 21)
        sol_cli_ms, sol_cli_val = cli_median("solution.py", 201)
        cli_speedup = base_cli_ms / sol_cli_ms if sol_cli_ms > 0 else float("inf")
        report["timing"]["cli_cross_process"] = {
            "S28_py_reference_ms": base_cli_ms,
            "solution_py_ms": sol_cli_ms,
            "speedup": cli_speedup,
            "S28_value": base_cli_val,
            "solution_value": sol_cli_val,
        }
        check("cross-process CLI medians also satisfy the 1/5 bound and agree",
              cli_speedup >= REQUIRED_SPEEDUP and bits64(float(base_cli_val)) == bits64(float(sol_cli_val)),
              f"S28={base_cli_ms:.4f}ms ({base_cli_val!r}), "
              f"solution={sol_cli_ms:.5f}ms ({sol_cli_val!r}), x{cli_speedup:.1f}")
    except Exception as exc:  # pragma: no cover
        check("cross-process CLI timing recorded", False, f"error: {exc!r}")

    # Resource readings (best effort; units depend on platform).
    ru_self = resource.getrusage(resource.RUSAGE_SELF)
    ru_child = resource.getrusage(resource.RUSAGE_CHILDREN)
    report["resources"] = {
        "ru_maxrss_self": ru_self.ru_maxrss,
        "ru_maxrss_children": ru_child.ru_maxrss,
        "note": "macOS ru_maxrss is in bytes; Linux is kilobytes",
        "cpu_count_os": os.cpu_count(),
    }
    print(f"[INFO] maxrss self={ru_self.ru_maxrss} children={ru_child.ru_maxrss} "
          f"(platform units); os.cpu_count={os.cpu_count()}")


def test_environment_record() -> None:
    import scipy
    import mpmath
    env = {
        "python": sys.version.replace("\n", " "),
        "python_executable": sys.executable,
        "numpy": np.__version__,
        "scipy": scipy.__version__,
        "mpmath": mpmath.__version__,
        "platform": platform.platform(),
        "machine": platform.machine(),
        "thread_env": {k: os.environ.get(k) for k in
                       ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
                        "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS")},
        "cwd": os.getcwd(),
        "here": HERE,
    }
    report["environment"] = env
    print("[INFO] environment=" + json.dumps(env, ensure_ascii=False))
    check("pinned runtime versions present (Python 3.11 / NumPy 1.26.3 / SciPy 1.13.1)",
          sys.version_info[:2] == (3, 11) and np.__version__ == "1.26.3"
          and scipy.__version__ == "1.13.1",
          f"py={sys.version_info.major}.{sys.version_info.minor} numpy={np.__version__} scipy={scipy.__version__}")


def main() -> int:
    t_start = perf_counter_ns()
    print(f"=== S28 run_tests (cwd={os.getcwd()}) ===")
    test_environment_record()
    test_public_sample()
    test_target_case()
    test_seed_sweep()
    test_zero_and_boundary_semantics()
    test_random_small_against_brute_force()
    test_crafted_n22_against_independent_oracles()
    test_large_integer_fallback()
    test_performance_gate()

    failed = [name for name, ok, _ in checks if not ok]
    elapsed_s = (perf_counter_ns() - t_start) / 1e9
    report["summary"] = {
        "total": len(checks),
        "passed": len(checks) - len(failed),
        "failed": failed,
        "elapsed_seconds": elapsed_s,
        "required_speedup": REQUIRED_SPEEDUP,
    }
    try:
        with open(os.path.join(HERE, "run_tests_report.json"), "w", encoding="utf-8") as fh:
            json.dump(report, fh, ensure_ascii=False, indent=2)
    except Exception as exc:  # pragma: no cover
        print(f"[WARN] could not write run_tests_report.json: {exc!r}")

    print(f"\n{len(checks) - len(failed)}/{len(checks)} checks passed "
          f"in {elapsed_s:.1f}s")
    if failed:
        print("FAILED:", failed)
        return 1
    print("ALL S28 CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
