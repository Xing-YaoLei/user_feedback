#!/usr/bin/env python3
"""AI-014 local test entry point.

Run with the task interpreter:

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python \
        run_tests.py

Checks
------
1. Counting semantics (single process, no torch.distributed): ignore-on-either-
   side, per-class intersection/union, absent classes keep their slot.
2. Shard isolation: ``own_shard(rank)`` == ``fixture.make(...)[rank]`` for many
   seeds, and rank 0 / rank 1 shards are genuinely different (no shared samples).
3. Real two-process Gloo run: rank 0's printed result equals the full reference
   computed from both shards; byte budget measured on the wire.
4. Naive per-pixel gathering on the long-mask mixed batch demonstrably exceeds
   the 4096-byte budget, so the aggregation is load-bearing.
"""

from __future__ import annotations

import json
import os
import random
import socket
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import fixture  # noqa: E402  (provided with the task; do not modify)
import sharded_eval as se  # noqa: E402

FAILS: list[str] = []
CHECKS = 0


def check(cond: bool, label: str, detail: str = "") -> None:
    global CHECKS
    CHECKS += 1
    if cond:
        print(f"  ok   {label}")
    else:
        print(f"  FAIL {label}" + (f"  [{detail}]" if detail else ""))
        FAILS.append(label)


def ref_counts(pairs, classes=se.CLASSES):
    """Independent pure-Python reference for one pair list."""
    out = []
    for c in range(classes):
        out.append([
            sum(1 for x, y in pairs if x == c and y == c),
            sum(1 for x, y in pairs if x == c or y == c),
        ])
    return out


def flatten(shard):
    return [p for row in shard for p in row]


# --------------------------------------------------------------------------
def test_counting():
    print("[1] counting semantics")
    rng = random.Random(20261211)
    cases = []
    # dense random, includes all labels
    cases.append([[rng.randrange(-1, 5), rng.randrange(-1, 5)] for _ in range(500)])
    # every pixel ignored on at least one side -> all zeros, slots preserved
    cases.append([[-1, 3], [2, -1], [-1, -1]] * 7)
    # empty shard
    cases.append([])
    # class 3 never occurs at all
    cases.append([[0, 1], [1, 2], [2, 0], [4, 4]])
    # single-class shard
    cases.append([[4, 4]] * 9)

    for i, pairs in enumerate(cases):
        got = se.counts_from_pairs(pairs).tolist()
        got = [[got[2 * c], got[2 * c + 1]] for c in range(se.CLASSES)]
        want = ref_counts([(x, y) for x, y in pairs if min(x, y) >= 0])
        check(got == want, f"case {i}: counts match reference", f"{got} != {want}")

    check(len(se.counts_from_pairs([])) == 2 * se.CLASSES,
          "payload always has 2*CLASSES int64 slots")
    zero = se.counts_from_pairs([[-1, -1]]).tolist()
    check(zero == [0] * (2 * se.CLASSES), "all-ignored batch yields [0,0] per class")

    # ignore on *either* side drops the pixel (the headline requirement)
    both = se.counts_from_pairs([[2, 2], [-1, 2], [2, -1]]).tolist()
    check(both[4] == 1 and both[5] == 1,
          "ignore on either side removes the pixel from that comparison",
          str(both))

    # union counted once per pixel, not per side
    u = se.counts_from_pairs([[0, 1]]).tolist()
    check(u[0] == 0 and u[1] == 1 and u[2] == 0 and u[3] == 1,
          "cross-class pixel contributes 1 to each union, 0 intersection", str(u))

    # regression: a row-structured shard must not be indexed along the wrong axis
    rowshard = [[[2, 2], [1, 1], [-1, 3]], [[0, 0], [2, 1], [4, 4]]]
    flat = se.flatten_shard(rowshard)
    got = se.counts_from_shard(rowshard).tolist()
    got = [[got[2 * c], got[2 * c + 1]] for c in range(se.CLASSES)]
    want = ref_counts([(x, y) for x, y in flat if min(x, y) >= 0])
    check(len(flat) == 6 and got == want,
          "row-structured shard is flattened before counting", f"{got} != {want}")
    check(got[4] == [1, 1], "nested-input regression case has the expected answer",
          str(got))
    try:
        se.counts_from_pairs([[[1, 2], [3, 4]]])
        check(False, "non-(N,2) pixel input is rejected")
    except ValueError:
        check(True, "non-(N,2) pixel input is rejected instead of mis-indexed")


def test_shard_isolation():
    print("[2] shard isolation vs fixture.make")
    bad = 0
    identical = 0
    for seed in range(0, 40):
        for a in (0, 1):
            for b in (0, 1):
                both = fixture.make(bool(a), bool(b), seed)
                d0 = se.shard_digest(se.own_shard(bool(a), bool(b), seed, 0))
                d1 = se.shard_digest(se.own_shard(bool(a), bool(b), seed, 1))
                if d0 != se.shard_digest(both[0]) or d1 != se.shard_digest(both[1]):
                    bad += 1
                if d0 == d1:
                    identical += 1
    check(bad == 0, "own_shard reproduces fixture.make's own slice (160 combos)",
          f"{bad} mismatches")
    check(identical == 0, "rank 0 and rank 1 sample sets are disjoint")

    both = fixture.make(True, True, 13)
    shapes = [(len(both[0]), len(both[0][0])), (len(both[1]), len(both[1][0]))]
    check(shapes == [(31, 84), (31, 83)],
          "long-mask mixed batch shape is (31x84, 31x83)", str(shapes))


def test_naive_pixel_gather_exceeds_budget():
    print("[3] why aggregation is required")
    both = fixture.make(True, True, 13)
    px = sum(len(row) for shard in both for row in shard)
    naive_bytes = 8 + px * 2          # int64 length word + one int8 pair per pixel
    check(naive_bytes > se.APP_BYTE_BUDGET,
          f"per-pixel gather needs {naive_bytes} B > {se.APP_BYTE_BUDGET} B budget")
    check(8 + se.PAYLOAD_BYTES <= se.APP_BYTE_BUDGET,
          f"aggregated payload {8 + se.PAYLOAD_BYTES} B fits the budget")


# --------------------------------------------------------------------------
def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def launch(a, b, seed, batches=1, timeout=180):
    """Spawn rank 0 and rank 1 as two independent OS processes."""
    port = free_port()
    tmp = tempfile.mkdtemp(prefix="pro244_ai014_")
    procs, mfiles = [], []
    for rank in (0, 1):
        env = dict(os.environ)
        env.update(RANK=str(rank), WORLD_SIZE="2", MASTER_ADDR="127.0.0.1",
                   MASTER_PORT=str(port), OMP_NUM_THREADS="1",
                   PYTHONUNBUFFERED="1")
        env.pop("PYTHONPATH", None)
        mf = os.path.join(tmp, f"metrics_{rank}.json")
        mfiles.append(mf)
        procs.append(subprocess.Popen(
            [sys.executable, "-I", os.path.join(HERE, "sharded_eval.py"),
             "--a", str(int(a)), "--b", str(int(b)), "--seed", str(seed),
             "--batches", str(batches), "--master-addr", "127.0.0.1",
             "--master-port", str(port), "--metrics", mf],
            cwd=tmp, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True))
        time.sleep(0.25)
    outs = []
    deadline = time.time() + timeout
    for p in procs:
        remaining = max(1.0, deadline - time.time())
        try:
            outs.append(p.communicate(timeout=remaining))
        except subprocess.TimeoutExpired:
            p.kill()
            outs.append(p.communicate())
            FAILS.append("process timed out")
    metrics = []
    for mf in mfiles:
        with open(mf, encoding="utf-8") as fh:
            metrics.append(json.load(fh))
    return procs, outs, metrics


def test_distributed():
    print("[4] two-process Gloo run (real processes)")
    scenario = dict(a=True, b=True, seed=13)          # long masks, mixed batch
    procs, outs, metrics = launch(**scenario)
    (o0, e0), (o1, e1) = outs
    m0, m1 = metrics

    check(procs[0].returncode == 0, "rank 0 exit 0", e0[-400:])
    check(procs[1].returncode == 0, "rank 1 exit 0", e1[-400:])
    check(m0["backend"] == "gloo" and m1["backend"] == "gloo",
          "backend is gloo on both ranks")

    got = json.loads(o0.strip().splitlines()[-1])
    both = fixture.make(scenario["a"], scenario["b"], scenario["seed"])
    want = fixture.reference(both)
    check(got == want, "rank 0 result == full reference, item by item", f"{got} != {want}")
    check(len(got) == 5, "result has one item per class (absent classes keep slot)")

    # rank isolation, observed from inside each process
    check(m0["shard_digests"] != m1["shard_digests"],
          "ranks hold different samples (no shared pixels)")
    check(m0["shard_digests"] == [se.shard_digest(both[0])],
          "rank 0 holds exactly its own shard")
    check(m1["shard_digests"] == [se.shard_digest(both[1])],
          "rank 1 holds exactly its own shard")
    check(m0["shard_shapes"] == [[31, 84]] and m1["shard_shapes"] == [[31, 83]],
          "each rank sees only its own shape", f"{m0['shard_shapes']} / {m1['shard_shapes']}")

    # resource contract
    check(m1["app_bytes"] <= se.APP_BYTE_BUDGET,
          f"rank1->rank0 payload {m1['app_bytes']} B <= {se.APP_BYTE_BUDGET} B")
    check(m0["app_bytes"] == m1["app_bytes"],
          "both ranks agree on the measured payload size")
    check(m0["app_bytes"] == 8 + se.PAYLOAD_BYTES,
          "payload is exactly one int64 length word + the 2*C int64 counts")
    check(m1["reverse_bytes"] == 8 and m0["reverse_bytes"] == 8,
          "reverse channel carries only an 8-byte sync token, no samples")
    check(m1["ack"] == se.ACK_TOKEN, "rank 1 sees the sync token")

    # local counts must be a genuine partial (not the full answer)
    check(m1["local_counts"] != m0["local_counts"],
          "partial counts differ across ranks (neither side alone has the answer)")

    print(f"     rank0={got}")
    print(f"     payload={m0['app_bytes']}B  reverse={m0['reverse_bytes']}B  "
          f"elapsed={m0['elapsed_ms']}ms")

    # published sample config, run end-to-end over the wire
    print("[4b] published sample config a=0 b=0 seed=13, two processes")
    procs, outs, metrics = launch(a=False, b=False, seed=13)
    (o0, e0), (o1, e1) = outs
    check(procs[0].returncode == 0 and procs[1].returncode == 0,
          "sample-config processes exit 0", (e0 + e1)[-300:])
    got = json.loads(o0.strip().splitlines()[-1])
    sample = [[2, 8], [1, 7], [0, 7], [0, 5], [2, 12]]
    check(got == sample, "published sample reproduced item by item", str(got))
    check(got[:4] == sample[:4], "published first four items reproduced", str(got[:4]))
    check(metrics[1]["app_bytes"] <= se.APP_BYTE_BUDGET,
          f"sample run payload {metrics[1]['app_bytes']} B <= budget")
    return metrics


def test_distributed_matrix():
    print("[5] reference agreement across configs and multi-batch")
    for a, b, seed, batches in [(0, 0, 13, 1), (1, 0, 3, 1), (0, 1, 8, 1),
                                (1, 1, 20, 1), (1, 1, 4, 3)]:
        procs, outs, metrics = launch(a, b, seed, batches)
        (o0, e0), (o1, e1) = outs
        if procs[0].returncode != 0 or procs[1].returncode != 0:
            check(False, f"run a={a} b={b} seed={seed} batches={batches}",
                  (e0 + e1)[-300:])
            continue
        got = json.loads(o0.strip().splitlines()[-1])
        want = [[0, 0] for _ in range(se.CLASSES)]
        for i in range(batches):
            r = fixture.reference(fixture.make(bool(a), bool(b), seed + i))
            want = [[w[0] + r[c][0], w[1] + r[c][1]] for c, w in enumerate(want)]
        m0, m1 = metrics
        ok = got == want and m1["app_bytes"] <= se.APP_BYTE_BUDGET
        check(ok, f"a={a} b={b} seed={seed} batches={batches} matches reference "
                  f"(payload {m1['app_bytes']}B)", f"{got} != {want}")


def main() -> int:
    print(f"python {sys.version.split()[0]}  |  {sys.executable}")
    import torch
    print(f"torch {torch.__version__}  gloo={torch.distributed.is_gloo_available()}")
    test_counting()
    test_shard_isolation()
    test_naive_pixel_gather_exceeds_budget()
    test_distributed()
    test_distributed_matrix()
    print()
    if FAILS:
        print(f"FAILED {len(FAILS)}/{CHECKS} checks")
        for f in FAILS:
            print(f"  - {f}")
        return 1
    print(f"PASSED all {CHECKS} checks")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
