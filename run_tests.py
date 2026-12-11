"""Local test entry point for AI-20261211-P08.

Usage (with the pinned interpreter)::

    /Users/.../runtime/bin/python -I run_tests.py [--verbose]

All checks use the sample generator shipped with the task (``P08.py``) plus a
handful of small synthetic wires for edge cases.  Nothing is downloaded and
only the Python 3.11 standard library is used.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import random
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import P08  # noqa: E402  (provided baseline generator)
import stream_parser as sp  # noqa: E402


def _norm(events):
    return [[pos, list(ev)] for pos, ev in events]


def _drive(chunks):
    par = sp.Parser()
    got = []
    for chunk in chunks:
        got.extend(par.feed(chunk))
    par.finish()
    return _norm(got)


def _chunked(wire, sizes):
    out, i = [], 0
    for size in sizes:
        if i >= len(wire):
            break
        if size <= 0:
            out.append(b"")
            continue
        out.append(wire[i:i + size])
        i += size
    if i < len(wire):
        out.append(wire[i:])
    return out


def _expect_stream(records, seed):
    example = P08.json_project(random.Random(seed), records)
    return bytes(example.data), [[pos, list(ev)] for pos, ev in example.events]


class Suite:
    def __init__(self, verbose=False):
        self.verbose = verbose
        self.passed = 0
        self.failed = 0
        self.cases = []

    def check(self, name, ok, detail=""):
        if ok:
            self.passed += 1
            if self.verbose:
                print(f"  PASS  {name}")
        else:
            self.failed += 1
            print(f"  FAIL  {name}  {detail}")

    def section(self, title):
        print(f"[{title}]")


# --------------------------------------------------------------- test groups

def test_shipped_sample(s: Suite):
    """The exact sample from question.json: 783 bytes, 16 events."""
    s.section("shipped sample (records=4, seed=17)")
    wire, expect = _expect_stream(4, 17)
    s.check("sample byte count is 783", len(wire) == 783, f"got {len(wire)}")
    s.check("sample event count is 16", len(expect) == 16, f"got {len(expect)}")

    preview = json.loads(open(os.path.join(HERE, "question.json"), encoding="utf-8").read())
    sample_events = preview["随题样例"]["事件预览"]
    s.check("first 12 events match question.json preview",
            expect[:len(sample_events)] == sample_events,
            f"{expect[:len(sample_events)]!r}")

    s.check("one whole chunk reproduces every event", _drive([wire]) == expect)

    per_byte = _drive([wire[i:i + 1] for i in range(len(wire))])
    s.check("byte-at-a-time reproduces every event", per_byte == expect)

    # Every single cut point must be equivalent to feeding it whole.
    two_way_bad = []
    for cut in range(len(wire) + 1):
        if _drive([wire[:cut], wire[cut:]]) != expect:
            two_way_bad.append(cut)
    s.check("all 784 two-way splits agree", not two_way_bad, f"bad cuts: {two_way_bad[:5]}")

    rng = random.Random(20261211)
    random_bad = 0
    for _ in range(300):
        sizes = [rng.choice([0, 1, 2, 3, 7, 13, 40, 97, 512]) for _ in range(200)]
        if _drive(_chunked(wire, sizes)) != expect:
            random_bad += 1
    s.check("300 random chunkings (incl. empty chunks) agree", random_bad == 0,
            f"{random_bad} bad")

    s.check("empty feeds never add events",
            _drive([wire[:59], b"", b"", wire[59:61], b"", wire[61:]]) == expect)
    return wire, expect


def test_ordering(s: Suite, wire, expect):
    """Row events land on the object's '}', end events on the array's ']'."""
    s.section("event timing")
    rows = [e for e in expect if e[1][0] == "row"]
    ends = [e for e in expect if e[1][0] == "end"]
    s.check("rows trigger on a closing brace", all(wire[p - 1] == 0x7D for p, _ in rows))
    s.check("ends trigger on a closing bracket", all(wire[p - 1] == 0x5D for p, _ in ends))
    s.check("4 groups -> 4 end events", len(ends) == 4, f"got {len(ends)}")
    s.check("12 objects -> 12 row events", len(rows) == 12, f"got {len(rows)}")
    s.check("positions strictly increase", all(
        b[0] > a[0] for a, b in zip(expect, expect[1:])))
    s.check("rows come before the end of their own group", all(
        any(r[0] == e[0] - 2 for r in rows) for e in ends))

    # A row must be readable without ever sending the group's closing bracket.
    for end_pos, _ in ends:
        par = sp.Parser()
        got = _norm(par.feed(wire[:end_pos - 2]))
        s.check(f"row before group tail @{end_pos - 2}", got and got[-1][1][0] == "row",
                f"{got[-3:]}")

    # Nothing may be emitted one byte earlier than the triggering byte.
    for pos, ev in expect:
        par = sp.Parser()
        got = _norm(par.feed(wire[:pos - 1]))
        s.check(f"no early event {ev[0]}@{pos}", all(g[0] < pos for g in got),
                f"{got[-2:]}")

    # Rows must never wait for the group tail: feeding up to each '}' yields it
    # immediately, with no further input.
    row_positions = [p for p, e in expect if e[0] == "row"]
    for pos in row_positions:
        par = sp.Parser()
        par.feed(wire[:pos])
        s.check(f"row @{pos} is readable on arrival", par.feed(b"") == [],
                f"{par.feed(b'')}")


def test_chunk_accounting(s: Suite, wire, expect):
    """Events come back from exactly the feed that consumed their byte."""
    s.section("chunk accounting")
    rng = random.Random(4242)
    for trial in range(20):
        sizes = [rng.choice([0, 1, 3, 9, 27, 64]) for _ in range(len(wire))]
        par = sp.Parser()
        base = 0
        bad = []
        seen = 0
        for size in sizes:
            if base >= len(wire):
                break
            chunk = wire[base:base + size]
            out = par.feed(chunk)
            lo, hi = base + 1, base + len(chunk)
            for pos, ev in _norm(out):
                if not (lo <= pos <= hi):
                    bad.append((pos, lo, hi))
            # every expected event in this byte range must have been emitted now
            want = [e for e in expect if lo <= e[0] <= hi]
            if _norm(out) != want:
                bad.append(("order", lo, hi, _norm(out), want))
            base += len(chunk)
            seen += len(out)
        par.finish()
        s.check(f"chunk accounting trial {trial}", not bad, f"{bad[:2]}")
        s.check(f"trial {trial} saw every event", seen == len(expect), f"{seen}")


def test_baseline_extremes(s: Suite):
    """Different record counts and seeds still round-trip exactly."""
    s.section("baseline sweep")
    for records, seed in [(1, 1), (2, 0), (3, 5), (7, 99), (50, 2026)]:
        wire, expect = _expect_stream(records, seed)
        s.check(f"records={records} seed={seed} whole", _drive([wire]) == expect)
        s.check(f"records={records} seed={seed} bytes",
                _drive([wire[i:i + 1] for i in range(len(wire))]) == expect)


def test_comments(s: Suite):
    """Comments may hold brackets, quotes and near-miss '*/' sequences."""
    s.section("comments")
    wire = (b"[ /* outer ] ) */\n"
            b"/* between */ {\"id\":7,\"text\":\"x*/y\\\"\"},"
            b" /* guessed { } ] */ {\"id\":8,\"text\":\"a}b\"} ]")
    expect = [[wire.index(b"},") + 1, ["row", 7, 'x*/y"']],
              [wire.rindex(b"} ]") + 1, ["row", 8, "a}b"]],
              [len(wire), ["end"]]]
    s.check("synthetic wire whole", _drive([wire]) == expect,
            f"{_drive([wire])}")
    bad = [c for c in range(len(wire) + 1) if _drive([wire[:c], wire[c:]]) != expect]
    s.check("synthetic wire all splits", not bad, f"{bad[:5]}")

    # An unterminated comment star just before the next chunk boundary.
    tricky = b"[ /* a * */ {\"id\":0,\"text\":\"t\"} ]"
    base = _drive([tricky])
    s.check("'* */' comment", base == [[len(tricky) - 2, ["row", 0, "t"]],
                                       [len(tricky), ["end"]]], f"{base}")
    s.check("'* */' split boundary",
            all(_drive([tricky[:c], tricky[c:]]) == base for c in range(len(tricky) + 1)))


def test_strings(s: Suite):
    """String content never drives structure, however unusual."""
    s.section("strings")
    payloads = ['a}', '//"', '馆/*', "*/", "[{]}", '\\"', "\\\\", "é", "x" * 40]
    for text in payloads:
        obj = json.dumps({"id": 1, "text": text}, ensure_ascii=False).encode()
        wire = b'[ /* c */ ' + obj + b' ]'
        got = _drive([wire])
        pos = wire.index(b"} ]") + 1
        ok = got == [[pos, ["row", 1, text]], [len(wire), ["end"]]]
        s.check(f"string {text!r}", ok, f"{got}")


def test_errors(s: Suite):
    s.section("rejections")
    def raises(data):
        par = sp.Parser()
        try:
            par.feed(data)
            par.finish()
        except sp.WireError:
            return True
        return False
    s.check("truncated array rejected", raises(b'[ {"id":1,"text":"a"'))
    s.check("missing text rejected", raises(b'[ {"id":1} ]'))
    s.check("end event absent when truncated", not any(
        ev[1][0] == "end" for ev in (_norm(sp.Parser().feed(b'[ {"id":1,"text":"a"}')))))


def test_throughput(s: Suite):
    s.section("throughput (single thread)")
    wire, expect = _expect_stream(4000, 17)
    t0 = time.perf_counter()
    got = _drive([wire])
    dt = time.perf_counter() - t0
    s.check("large stream correct", got == expect, f"{len(got)} vs {len(expect)}")
    print(f"  {len(wire)} bytes / {len(got)} events in {dt * 1e3:.1f} ms "
          f"({len(wire) / dt / 1e6:.2f} MB/s)")


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--verbose", "-v", action="store_true")
    args = cli.parse_args()

    suite = Suite(args.verbose)
    t0 = time.perf_counter()
    wire, expect = test_shipped_sample(suite)
    test_ordering(suite, wire, expect)
    test_chunk_accounting(suite, wire, expect)
    test_baseline_extremes(suite)
    test_comments(suite)
    test_strings(suite)
    test_errors(suite)
    test_throughput(suite)
    dt = time.perf_counter() - t0

    print()
    print(f"{suite.passed} passed, {suite.failed} failed, {dt:.2f} s")
    return 1 if suite.failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
