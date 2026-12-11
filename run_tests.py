#!/usr/bin/env python3
"""Local acceptance test and benchmark for AI-20261211-S02.

Task: for 96 heterogeneous Beta(a, b) cases with both probability-axis
endpoints extremely close to 1 (tier 1 fixture from S02.py), read the mass
between the endpoints with per-item relative error <= 2e-10, and keep the
whole single-threaded batch at <= 1/30 of the bundled 85-digit mpmath
high-precision baseline on the same machine.

This entry point:
  1. replays the public tier-0 sample and checks it against the values
     embedded in question.json;
  2. replays the tier-1 seed-17 96-case fixture and checks every item
     against the bundled mpmath reference (S02.fixture's ref);
  3. adds extra seeds and synthetic edge cases for coverage;
  4. benchmarks the shipped solver (and each backend) against the exact
     S02 reference closure using the same resident-input / median protocol;
  5. records interpreter, package, compiler and resource readings into
     scratch/run_report.json.

Run with the pinned interpreter, e.g.:
    /Users/.../runtime/bin/python run_tests.py
Exit code 0 means every acceptance condition passed.
"""

from __future__ import annotations

import json
import os
import platform
import resource
import shutil
import subprocess
import sys
import time
from pathlib import Path

# Fixed single-thread runtime: set thread pools before importing NumPy.
for _v in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
           "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS",
           "BLIS_NUM_THREADS"):
    os.environ[_v] = "1"

HERE = Path(__file__).resolve().parent
SCRATCH = HERE / "scratch"
SCRATCH.mkdir(exist_ok=True)
sys.path.insert(0, str(HERE))

import numpy as np  # noqa: E402
import mpmath as mp  # noqa: E402
import scipy  # noqa: E402

import S02  # noqa: E402
import solution  # noqa: E402

REL_TOL = 2e-10
SPEED_MIN = 30.0
BENCH_REPEATS = 25
EXTRA_SEEDS = (1, 2, 3, 7, 42)


class Report:
    def __init__(self) -> None:
        self.checks: list[dict] = []
        self.lines: list[str] = []
        self.build_log: list[str] = []

    def check(self, name: str, ok: bool, detail: str = "") -> bool:
        self.checks.append({"name": name, "passed": bool(ok), "detail": detail})
        tag = "PASS" if ok else "FAIL"
        line = f"[{tag}] {name}" + (f" -- {detail}" if detail else "")
        self.lines.append(line)
        print(line, flush=True)
        return bool(ok)

    def info(self, msg: str) -> None:
        self.lines.append(msg)
        print(msg, flush=True)


def rel_errors(got, ref) -> np.ndarray:
    g = np.asarray(got, dtype=np.float64)
    r = np.asarray(ref, dtype=np.float64)
    return np.abs(g - r) / np.abs(r)


def time_median(fn, repeats: int = BENCH_REPEATS, warmup: int = 3):
    for _ in range(warmup):
        fn()
    samples = []
    for _ in range(repeats):
        t0 = time.perf_counter_ns()
        fn()
        samples.append((time.perf_counter_ns() - t0) / 1e6)  # ms
    samples.sort()
    med = float(np.median(samples))
    return med, min(samples), samples


def ensure_native(report: Report):
    """Compile native/beta_interval.cpp with the documented clang++."""
    src = HERE / "native" / "beta_interval.cpp"
    lib = HERE / "build" / solution._lib_name()
    if os.environ.get("BETA_SOLVER_NO_NATIVE") == "1":
        report.info("native core disabled via BETA_SOLVER_NO_NATIVE=1")
        return None, "disabled"
    clang = None
    for cand in ("/usr/bin/clang++", shutil.which("clang++"),
                 shutil.which("g++"), shutil.which("c++")):
        if cand and Path(cand).exists():
            clang = cand
            break
    if clang is None:
        report.info("no C++ compiler found; using NumPy backend")
        return None, "no-compiler"
    lib.parent.mkdir(parents=True, exist_ok=True)
    if lib.exists() and lib.stat().st_mtime >= src.stat().st_mtime:
        report.info(f"native core already built: {lib.relative_to(HERE)}")
        return lib, "prebuilt"
    if sys.platform == "darwin":
        cmd = [clang, "-std=c++17", "-O2", "-dynamiclib", "-fPIC",
               "-o", str(lib), str(src)]
    else:
        cmd = [clang, "-std=c++17", "-O2", "-shared", "-fPIC",
               "-o", str(lib), str(src)]
    report.build_log.append(" ".join(cmd))
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    except Exception as exc:  # noqa: BLE001 - record any build failure
        report.build_log.append(f"build raised {type(exc).__name__}: {exc}")
        report.info(f"native build failed ({exc}); using NumPy backend")
        return None, f"build-exception:{exc}"
    report.build_log.append(p.stdout)
    report.build_log.append(p.stderr)
    if p.returncode != 0 or not lib.exists():
        report.info(f"native build rc={p.returncode}; using NumPy backend")
        return None, f"build-rc={p.returncode}"
    version = subprocess.run([clang, "--version"], capture_output=True,
                             text=True).stdout.strip().splitlines()
    report.info("native core compiled with " + (version[0] if version else clang))
    return lib, "compiled"


def run_s02_cli(tier: int, seed: int, repeats: int | None = None):
    cmd = [sys.executable, str(HERE / "S02.py"), str(tier), str(seed), "--all"]
    if repeats is not None:
        cmd += ["--repeats", str(repeats)]
    p = subprocess.run(cmd, cwd=str(HERE), capture_output=True, text=True,
                       timeout=300, env=os.environ.copy())
    if p.returncode != 0:
        raise RuntimeError(f"S02.py tier={tier} failed rc={p.returncode}\n{p.stderr}")
    line = p.stdout.strip().splitlines()[-1]
    return json.loads(line), p.stderr


def main() -> int:
    rep = Report()
    question = json.loads((HERE / "question.json").read_text(encoding="utf-8"))

    env_info = {
        "python": sys.executable,
        "python_version": sys.version.split()[0],
        "platform": platform.platform(),
        "machine": platform.machine(),
        "numpy": np.__version__,
        "scipy": scipy.__version__,
        "mpmath": mp.__version__,
        "cpu_count": os.cpu_count(),
        "thread_env": {v: os.environ.get(v) for v in
                       ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS",
                        "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS")},
        "perf_counter_resolution_ns": time.get_clock_info("perf_counter").resolution * 1e9,
    }
    rep.info("environment: " + json.dumps(env_info, ensure_ascii=False))

    native_lib, native_status = ensure_native(rep)
    backend_used = solution.backend_name()
    rep.info(f"solver auto backend -> {backend_used} (native build: {native_status})")

    all_ok = True
    metrics: dict = {"accuracy": {}, "timing_ms": {}, "resources": {}}

    # ------------------------------------------------------------------ #
    # 1. Public tier-0 sample vs question.json preview + S02 CLI replay
    # ------------------------------------------------------------------ #
    preview = question["随题样例"]["结果预览"]
    rng0 = np.random.default_rng(17)
    d0, ref0 = S02.fixture(rng0, 0)
    got0 = solution.solve_batch(d0["a"], d0["b"], d0["lo"], d0["hi"])
    rel0_preview = rel_errors(got0, preview)
    ok_preview = bool(np.all(rel0_preview <= REL_TOL)) and len(got0) == len(preview)
    all_ok &= rep.check(
        "public tier-0 sample matches question.json preview (2e-10 rel)",
        ok_preview,
        f"n={len(got0)} worst_rel={rel0_preview.max():.3e}")
    metrics["accuracy"]["tier0_seed17_vs_preview"] = {
        "n": len(got0), "worst_rel": float(rel0_preview.max()),
        "max_index": int(rel0_preview.argmax())}

    cli0, _ = run_s02_cli(0, 17)
    rel_cli0 = rel_errors(cli0["values"], preview)
    ok_cli0 = bool(np.all(rel_cli0 <= 1e-15))
    all_ok &= rep.check(
        "bundled S02.py tier-0 CLI reproduces embedded preview",
        ok_cli0, f"worst_rel={rel_cli0.max():.3e}")

    # our tier-0 reading vs the in-process mpmath reference as well
    exp0 = ref0()
    rel0_ref = rel_errors(got0, exp0)
    all_ok &= rep.check(
        "tier-0 solver vs mpmath85 reference",
        bool(np.all(rel0_ref <= REL_TOL)),
        f"worst_rel={rel0_ref.max():.3e}")

    # ------------------------------------------------------------------ #
    # 2. Core acceptance: tier-1 seed 17, 96 cases, every item
    # ------------------------------------------------------------------ #
    rng1 = np.random.default_rng(17)
    d1, ref1 = S02.fixture(rng1, 1)
    a1, b1, lo1, hi1 = d1["a"], d1["b"], d1["lo"], d1["hi"]
    expected1 = ref1()  # bundled 85-digit mpmath standard results
    (SCRATCH / "expected_tier1_seed17.json").write_text(
        json.dumps({"seed": 17, "tier": 1, "reference_dps": 85,
                     "values": expected1}, ensure_ascii=False),
        encoding="utf-8")

    backend_results = {}
    for backend in ("auto", "numpy", "native"):
        if backend == "native" and native_lib is None:
            continue
        got = solution.solve_batch(a1, b1, lo1, hi1, backend=backend)
        rel = rel_errors(got, expected1)
        worst = float(rel.max())
        wi = int(rel.argmax())
        nfail = int(np.sum(rel > REL_TOL))
        backend_results[backend] = {
            "n": len(got), "worst_rel": worst, "worst_index": wi,
            "failures_above_tol": nfail,
            "worst_reference": expected1[wi], "worst_output": got[wi]}
        ok = len(got) == 96 and nfail == 0
        all_ok &= rep.check(
            f"tier-1 seed17 96 items [{backend}] per-item rel<=2e-10",
            ok,
            f"worst_rel={worst:.3e} at #{wi} "
            f"(ref={expected1[wi]:.6e}, got={got[wi]:.6e}); failures={nfail}")

    metrics["accuracy"]["tier1_seed17"] = backend_results

    # Full per-item record of the shipped (auto) path for audit.
    got_auto1 = solution.solve_batch(a1, b1, lo1, hi1)
    rel_auto1 = rel_errors(got_auto1, expected1)
    comparison_path = SCRATCH / "solver_tier1_seed17_comparison.json"
    comparison_path.write_text(json.dumps({
        "task": question.get("题号"),
        "seed": 17, "tier": 1, "reference_dps": 85,
        "relative_tolerance": REL_TOL, "backend": backend_used,
        "a": [int(x) for x in a1], "b": [int(x) for x in b1],
        "lo": [float(x) for x in lo1], "hi": [float(x) for x in hi1],
        "reference_mpmath85": [float(x) for x in expected1],
        "solver_auto": [float(x) for x in got_auto1],
        "rel_error": [float(x) for x in rel_auto1],
    }, ensure_ascii=False, indent=1), encoding="utf-8")
    rep.info(f"per-item comparison record: {comparison_path.relative_to(HERE)}")

    # ------------------------------------------------------------------ #
    # 3. Extra seeds + synthetic edge coverage (vs direct mpmath85)
    # ------------------------------------------------------------------ #
    seed_stats = {}
    for seed in EXTRA_SEEDS:
        rngx = np.random.default_rng(seed)
        dx, refx = S02.fixture(rngx, 1)
        ex = refx()
        gx = solution.solve_batch(dx["a"], dx["b"], dx["lo"], dx["hi"])
        rx = rel_errors(gx, ex)
        seed_stats[str(seed)] = {"n": len(gx), "worst_rel": float(rx.max()),
                                 "failures": int(np.sum(rx > REL_TOL))}
        all_ok &= rep.check(
            f"tier-1 extra seed {seed} accuracy",
            bool(np.all(rx <= REL_TOL)), f"worst_rel={rx.max():.3e}")
    metrics["accuracy"]["extra_seeds"] = seed_stats

    # Synthetic extremes inside/near the fixture parameter envelope.
    syn = [
        (1, 3, 1 - 2e-5, 1 - 2e-5 * 0.80),
        (10, 15, 1 - 3e-4, 1 - 3e-4 * 0.94),
        (10, 15, 1 - 2e-5, 1 - 2e-5 * 0.80),
        (1, 15, 1 - 3e-4, 1 - 3e-4 * 0.94),
        (6, 9, 1 - 1e-6, 1 - 1e-6 * 0.99),
        (10, 3, 1 - 1e-3, 1 - 1e-3 * 0.5),
        (2, 12, 1 - 1e-2, 1 - 1e-2 * 0.9),
        (9, 14, 1 - 5e-5, 1 - 5e-5 * 0.85),
    ]
    sa = np.array([s[0] for s in syn], dtype=np.int64)
    sb = np.array([s[1] for s in syn], dtype=np.int64)
    slo = np.array([s[2] for s in syn], dtype=np.float64)
    shi = np.array([s[3] for s in syn], dtype=np.float64)
    with mp.workdps(85):
        syn_ref = [float(mp.betainc(int(x), int(y), float(u), float(v),
                                    regularized=True))
                   for x, y, u, v in zip(sa, sb, slo, shi)]
    syn_got = solution.solve_batch(sa, sb, slo, shi)
    syn_rel = rel_errors(syn_got, syn_ref)
    metrics["accuracy"]["synthetic_edges"] = [
        {"case": list(c), "ref": r, "got": g, "rel": float(e)}
        for c, r, g, e in zip(syn, syn_ref, syn_got, syn_rel)]
    all_ok &= rep.check(
        "synthetic near-1 edge cases accuracy",
        bool(np.all(syn_rel <= REL_TOL)), f"worst_rel={syn_rel.max():.3e}")

    # ------------------------------------------------------------------ #
    # 4. Timing: resident inputs, prep+assembly inside the timed call,
    #    medians of repeated runs; candidate vs bundled mpmath baseline
    # ------------------------------------------------------------------ #
    def cand_auto():
        return solution.solve_batch(a1, b1, lo1, hi1)

    med_auto, min_auto, samp_auto = time_median(cand_auto)
    med_ref, min_ref, samp_ref = time_median(ref1)
    speedup = med_ref / med_auto
    metrics["timing_ms"] = {
        "protocol": f"perf_counter_ns, median of {BENCH_REPEATS} after 3 warmups; "
                    "inputs resident; timed call includes conversion + assembly",
        "candidate_auto_median_ms": med_auto,
        "candidate_auto_min_ms": min_auto,
        "reference_mpmath85_median_ms": med_ref,
        "reference_mpmath85_min_ms": min_ref,
        "speedup_median_ratio": speedup,
        "required_speedup": SPEED_MIN,
        "candidate_limit_ms_ref_over_30": med_ref / SPEED_MIN,
        "candidate_auto_samples_ms": samp_auto,
        "reference_samples_ms": samp_ref,
        "backend": backend_used,
    }
    ok_speed = speedup >= SPEED_MIN
    all_ok &= rep.check(
        f"batch speed >= 30x bundled high-precision baseline (median ratio)",
        ok_speed,
        f"ours={med_auto:.4f} ms  ref={med_ref:.4f} ms  "
        f"ratio={speedup:.1f}x  limit={med_ref/30:.4f} ms")

    if native_lib is not None:
        med_nat, min_nat, _ = time_median(
            lambda: solution.solve_batch(a1, b1, lo1, hi1, backend="native"))
        metrics["timing_ms"]["candidate_native_median_ms"] = med_nat
        metrics["timing_ms"]["candidate_native_min_ms"] = min_nat
        metrics["timing_ms"]["native_speedup"] = med_ref / med_nat
        all_ok &= rep.check(
            "native backend speed >= 30x baseline",
            med_ref / med_nat >= SPEED_MIN,
            f"native={med_nat:.4f} ms ratio={med_ref/med_nat:.1f}x")

    med_np, min_np, _ = time_median(
        lambda: solution.solve_batch(a1, b1, lo1, hi1, backend="numpy"))
    metrics["timing_ms"]["candidate_numpy_median_ms"] = med_np
    metrics["timing_ms"]["candidate_numpy_min_ms"] = min_np
    metrics["timing_ms"]["numpy_speedup"] = med_ref / med_np

    # Official bundled harness reading (S02.py's own median protocol).
    cli1, _ = run_s02_cli(1, 17, repeats=21)
    metrics["timing_ms"]["s02_cli_tier1_reference_ms_median21"] = \
        cli1["reference_ms"]
    metrics["timing_ms"]["s02_cli_tier1_values_match_seed17"] = bool(
        np.allclose(cli1["values"], expected1, rtol=0, atol=0) or
        rel_errors(cli1["values"], expected1).max() < 1e-15)
    rep.info(f"S02.py CLI tier1 --repeats 21 reference_ms="
             f"{cli1['reference_ms']:.4f}")

    # ------------------------------------------------------------------ #
    # 5. Resource readings
    # ------------------------------------------------------------------ #
    ru = resource.getrusage(resource.RUSAGE_SELF)
    ruch = resource.getrusage(resource.RUSAGE_CHILDREN)
    metrics["resources"] = {
        "self_maxrss_raw": ru.ru_maxrss,
        "self_maxrss_unit": "bytes" if sys.platform == "darwin" else "KB",
        "self_user_cpu_s": ru.ru_utime,
        "self_system_cpu_s": ru.ru_stime,
        "children_user_cpu_s": ruch.ru_utime,
        "children_system_cpu_s": ruch.ru_stime,
        "single_thread_env_forced": True,
        "numpy_threading_note": "solver uses elementwise ufuncs on <=96x10 "
                                "arrays and no BLAS calls; thread pools set to 1",
    }

    report = {
        "task": question.get("题号"),
        "title": question.get("题名"),
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "all_passed": all_ok,
        "environment": env_info,
        "native_build": {"status": native_status, "log_tail": rep.build_log[-8:]},
        "checks": rep.checks,
        "metrics": metrics,
    }
    out_path = SCRATCH / "run_report.json"
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2),
                        encoding="utf-8")
    rep.info(f"report written: {out_path}")

    print("=" * 72, flush=True)
    if all_ok:
        print("RUN_TESTS_OK: all acceptance conditions passed", flush=True)
        return 0
    print("RUN_TESTS_FAIL: one or more checks failed", flush=True)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
