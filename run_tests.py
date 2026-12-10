#!/usr/bin/env python3
"""AI-022 本地测试入口。

用题目指定的解释器运行::

    /Users/yaoleyxing/.../runtime/bin/python run_tests.py            # 全部
    /Users/yaoleyxing/.../runtime/bin/python run_tests.py -k resync  # 按名筛

覆盖（都直接对着 ``fixture.py`` 的线上字节与期望事件核对，不依赖网络）：

1. 样例: 流首 48 字节、第一项发布事件、12 个事件。
2. 整流: 12 个事件逐项一致；坏帧占序号、好帧给样本。
3. 任意分块: 逐字节 / 随机分块 / 一次性 / 合并，事件序列完全相同。
4. 独立时限: 全部字节到齐后不再喂任何东西，事件已全部成熟（欠 0 多 0），
   并在"帧的 CRC 尾最后一字节"处正是它成熟的瞬间。
5. 迁移: 在每一个字节边界处快照 + 新实例恢复，事件序列不变、不重发，
   恢复资料 ≤512 字节。
6. 八波: seed 递增串联，序号整流连续；随机波次中途迁移。
7. 畸形前缀: 帧边界不可确定时明确失败而非无限缓冲。

退出码 0 = 全过。
"""

from __future__ import annotations

import argparse
import os
import random
import sys
import traceback

# 允许用 `python -I run_tests.py` 运行（隔离模式不会把脚本目录放进 sys.path）。
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from decoder import (
    MAX_BODY,
    MAX_PREFIX_BYTES,
    STATE_LIMIT,
    FrameDecoder,
    ProtocolError,
)
from fixture import fixture

HEAD_HEX = (
    "92017b2273223a22e8939d5c6ee5858934323433e8939d5c6ee5858934323433e8939d5c"
    "6ee5858934323433e8939d5c"
)
#: 直接抄自 question.json「随题样例」。
FIRST_EVENT = [
    "ok",
    0,
    "蓝\n光4243蓝\n光4243蓝\n光4243蓝\n光4243蓝\n光4243蓝\n光4243蓝\n光4243"
    "蓝\n光4243蓝\n光4243蓝\n光4243蓝\n光4243",
]
TOTAL_EVENTS = 12

_failures: list[str] = []
_skipped: list[str] = []
_passed: list[str] = []


# --------------------------------------------------------------------- 工具
def check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(msg)


def wire(parts) -> bytes:
    return b"".join(raw for raw, _ in parts)


def expected(parts) -> list:
    out = []
    for _, evs in parts:
        out.extend(evs)
    return out


def expected_renumbered(parts, base: int) -> list:
    """fixture 的序号是波内序号；整流后应加上该波的基准。"""
    out = []
    for _, evs in parts:
        for ev in evs:
            ev = list(ev)
            ev[1] += base
            out.append(ev)
    return out


def run_chunks(data: bytes, chunks) -> list:
    """按给定分块喂完整个流，返回全部事件。"""
    d = FrameDecoder()
    events = []
    for c in chunks:
        events.extend(d.feed(c))
    return events


def test(name):
    def deco(fn):
        fn._case_name = name
        return fn

    return deco


CASES = []


def case(fn):
    CASES.append(fn)
    return fn


# --------------------------------------------------------------------- 用例
@case
@test("sample-head")
def test_sample_head() -> None:
    parts = fixture(13)
    data = wire(parts)
    check(data[: len(HEAD_HEX) // 2].hex() == HEAD_HEX, "流首 48 字节与样例不符")
    d = FrameDecoder()
    events = d.feed(data)
    check(events[0] == FIRST_EVENT, f"第一项发布事件不符: {events[0]!r}")
    check(len(events) == TOTAL_EVENTS, f"总事件数 {len(events)} != {TOTAL_EVENTS}")


@case
@test("stream-exact")
def test_stream_exact() -> None:
    parts = fixture(13)
    events = run_chunks(wire(parts), [wire(parts)])
    check(events == expected(parts), "整段一次性解码的事件序列与期望不符")
    # 坏帧占序号：i%6==2 的帧发布 bad_crc 且后面好帧序号连续。
    seqs = [e[1] for e in events]
    check(seqs == list(range(12)), f"序号不是 0..11 连续: {seqs}")
    for ev, (_, evs) in zip(events, parts):
        check(ev == evs[0], f"逐帧事件不符: {ev!r} != {evs[0]!r}")
    bad = [e for e in events if e[0] == "bad_crc"]
    check([e[1] for e in bad] == [2, 8], f"坏帧序号应为 2,8，实际 {bad}")


@case
@test("arbitrary-chunking")
def test_arbitrary_chunking() -> None:
    parts = fixture(13)
    data = wire(parts)
    want = expected(parts)
    per_byte = run_chunks(data, [bytes([b]) for b in data])
    check(per_byte == want, "逐字节喂入的事件序列不符")
    rng = random.Random(20261211)
    for trial in range(60):
        chunks, i = [], 0
        while i < len(data):
            n = rng.choice([1, 1, 2, 3, 5, 7, 13, 64, 200, 1000])
            chunks.append(data[i : i + n])
            i += n
        got = run_chunks(data, chunks)
        check(got == want, f"随机分块 #{trial} 事件序列不符")
    check(run_chunks(data, []) == [], "空输入不应产出事件")


@case
@test("maturity-no-lookahead")
def test_maturity_no_lookahead() -> None:
    """每个事件的成熟点必须正好是该帧 CRC 尾的最后一字节，不能等下一帧。"""
    parts = fixture(13)
    d = FrameDecoder()
    events = []
    offset = 0
    for raw, evs in parts:
        # 逐字节喂到本帧末尾之前，不应有任何新事件。
        for k in range(len(raw) - 1):
            new = d.feed(raw[k : k + 1])
            check(new == [], f"偏移 {offset + k} 处提前成熟了 {new!r}")
        new = d.feed(raw[len(raw) - 1 :])
        check(new == evs, f"帧末尾（偏移 {offset + len(raw) - 1}）成熟事件 {new!r} != {evs!r}")
        events.extend(new)
        offset += len(raw)
    check(events == expected(parts), "成熟点扫描后的事件序列不符")
    check(d.pending is False and d.pending_bytes == 0, "整流读完不应留半帧")
    check(d.ordinal == TOTAL_EVENTS, f"序号计数 {d.ordinal} != {TOTAL_EVENTS}")


@case
@test("idle-completeness")
def test_idle_completeness() -> None:
    """上游停顿：字节到齐后不再喂，事件欠 0 多 0。"""
    parts = fixture(13)
    data = wire(parts)
    d = FrameDecoder()
    events = list(d.feed(data))
    # 上游此刻已停顿，不再有任何字节；已成熟事件必须全部到手。
    check(len(events) == len(expected(parts)), "字节到齐后仍有事件未成熟（欠发）")
    check(d.feed(b"") == [], "停顿后重复 feed 空块不应多发事件")
    check(d.snapshot() is not None, "停顿时应可快照")


@case
@test("resume-every-offset")
def test_resume_every_offset() -> None:
    """在每个字节边界处迁移：新实例只拿资料 + 余下输入，不重发。"""
    parts = fixture(4)
    data = wire(parts)
    want = expected(parts)
    for cut in range(len(data) + 1):
        d = FrameDecoder()
        published = list(d.feed(data[:cut]))
        blob = d.snapshot()
        check(len(blob) <= STATE_LIMIT, f"cut={cut} 恢复资料 {len(blob)} 字节超 512")
        d2 = FrameDecoder.restore(blob)
        more = list(d2.feed(data[cut:]))
        got = published + more
        check(got == want, f"cut={cut} 迁移后事件序列不符")
        # 新实例不应重发 cut 之前的事件。
        check(all(m not in published for m in more), f"cut={cut} 迁移后发生重发")
        check(d2.ordinal == len(want), f"cut={cut} 迁移后序号 {d2.ordinal} != {len(want)}")


@case
@test("resume-mid-frame-chunked")
def test_resume_mid_frame_chunked() -> None:
    """在帧内部迁移后，余下输入仍可继续任意分块。"""
    parts = fixture(13)
    data = wire(parts)
    want = expected(parts)
    rng = random.Random(7)
    for _ in range(40):
        cut = rng.randrange(len(data) + 1)
        d = FrameDecoder()
        published = list(d.feed(data[:cut]))
        d2 = FrameDecoder.restore(d.snapshot())
        rest = data[cut:]
        i, more = 0, []
        while i < len(rest):
            n = rng.randrange(1, 9)
            more.extend(d2.feed(rest[i : i + n]))
            i += n
        check(published + more == want, f"cut={cut} 迁移后分块喂入不符")


@case
@test("eight-waves")
def test_eight_waves() -> None:
    """八个完整逻辑波次，seed 递增，序号整流连续；任意字节处可迁移。"""
    rng = random.Random(99)
    d = FrameDecoder()
    all_events, want = [], []
    for wave, seed in enumerate(range(13, 21)):
        parts = fixture(seed)
        want.extend(expected_renumbered(parts, wave * TOTAL_EVENTS))
        data = wire(parts)
        # 每波随机切一刀做迁移，验证跨波不重发、序号连续。
        cut = rng.randrange(len(data) + 1)
        all_events.extend(d.feed(data[:cut]))
        d = FrameDecoder.restore(d.snapshot())
        all_events.extend(d.feed(data[cut:]))
    check(all_events == want, "八波串联事件序列不符")
    check([e[1] for e in all_events] == list(range(len(want))), "八波序号未整流连续")
    check(len(want) == 12 * 8, f"八波事件数 {len(want)} != 96")


@case
@test("state-size-bound")
def test_state_size_bound() -> None:
    """半帧挂在手里时的资料也必须 ≤512 字节（本流最大帧 147 字节正文）。"""
    parts = fixture(13)
    data = wire(parts)
    d = FrameDecoder()
    worst, worst_at = 0, None
    for n, b in enumerate(data):
        d.feed(bytes([b]))
        size = len(d.snapshot())
        if size > worst:
            worst, worst_at = size, n
    check(worst <= STATE_LIMIT, f"最坏恢复资料 {worst} 字节超 512（偏移 {worst_at}）")
    # fixture 逐字节喂完后再检查一次：最坏值应明显小于 512，不是"擦线"。
    check(worst <= 200, f"最坏恢复资料 {worst} 字节，离 512 太近")


@case
@test("state-limit-is-hard")
def test_state_limit_is_hard() -> None:
    """上限是硬不变式：装不下的半帧必须明确失败，而不是默默产出超大资料。"""
    import struct
    import zlib

    body = b'{"s":"' + b"x" * 700 + b'","i":0}'  # 714 字节，超出 512 能装下的量
    n = len(body)
    pre = b""
    m = n
    while m >= 0x80:
        pre += bytes([(m & 0x7F) | 0x80])
        m >>= 7
    pre += bytes([m])
    frame = pre + body + struct.pack("<I", zlib.crc32(body) & 0xFFFFFFFF)

    # 整帧一次到齐：不必保留任何状态，资料很小，应当成功。
    d = FrameDecoder()
    ev = d.feed(frame)
    check(ev == [["ok", 0, "x" * 700]], f"整帧到齐应成功: {ev!r}")
    check(len(d.snapshot()) < 16, "整流读完后的资料应只剩序号")

    # 正文被切开：必须留 ~600 字节在手里，装不进 512 就得报错。
    d2 = FrameDecoder()
    try:
        d2.feed(frame[:600])
    except ProtocolError as exc:
        check("恢复资料" in str(exc) or "半帧" in str(exc), f"错误信息应说明原因: {exc}")
    else:
        raise AssertionError("装不下的半帧应抛 ProtocolError")
    check(d2.broken, "报错后应进入不可用状态")

    # 放大上限则可继续，且资料确实落在放宽后的上限内。
    d3 = FrameDecoder(max_state=1024)
    check(d3.feed(frame[:600]) == [], "放宽上限后应接受半帧")
    check(len(d3.snapshot()) <= 1024, "放宽上限后的资料应 ≤1024")
    check(d3.feed(frame[600:]) == [["ok", 0, "x" * 700]], "续喂后事件不符")


@case
@test("restore-validation")
def test_restore_validation() -> None:
    d = FrameDecoder()
    d.feed(wire(fixture(13))[:50])
    blob = d.snapshot()
    d2 = FrameDecoder.restore(blob)
    check(d2.ordinal == d.ordinal and d2.pending_bytes == d.pending_bytes, "恢复后状态不一致")
    for bad in (b"", b"\x00", blob[:-1], blob + b"\x00", blob[:1] + b"\x02"):
        try:
            FrameDecoder.restore(bad)
        except ValueError:
            continue
        # 极少数截断恰好仍合法，只要不静默产出错误状态即可。
        raise AssertionError(f"畸形恢复资料应报错: {bad!r}")


@case
@test("malformed-prefix")
def test_malformed_prefix() -> None:
    d = FrameDecoder()
    try:
        d.feed(b"\x80" * MAX_PREFIX_BYTES)
    except ProtocolError:
        pass
    else:
        raise AssertionError("超长 varint 前缀应抛 ProtocolError")
    check(d.broken, "出错后应进入不可用状态")
    try:
        d.feed(b"")
    except RuntimeError:
        pass
    else:
        raise AssertionError("错误态实例不应继续接受输入")
    try:
        d.snapshot()
    except RuntimeError:
        pass
    else:
        raise AssertionError("错误态实例不应可快照")
    # 帧长超过 max_body：帧边界虽可确定，但会被逼着缓冲无上限，明确拒绝。
    d2 = FrameDecoder(max_body=400)
    try:
        d2.feed(b"\xff\x03")  # varint 511 > 400
    except ProtocolError:
        pass
    else:
        raise AssertionError("超限帧长应抛 ProtocolError")


@case
@test("zero-length-and-bad-body")
def test_zero_length_and_bad_body() -> None:
    """fixture 之外的边界：0 长正文、CRC 通过但正文不是 JSON。

    fixture 只产出 ok / bad_crc 两种事件，这里的 ``bad_body`` 是解码器对
    "CRC 通过但取不到样本"的显式扩展——它照样占一个序号、只报一次。
    """
    import json
    import struct
    import zlib

    def frame(body: bytes, corrupt: bool = False) -> bytes:
        n = len(body)
        pre = b""
        while n >= 0x80:
            pre += bytes([(n & 0x7F) | 0x80])
            n >>= 7
        pre += bytes([n])
        crc = zlib.crc32(body) & 0xFFFFFFFF
        if corrupt:
            crc ^= 0xFFFFFFFF
        return pre + body + struct.pack("<I", crc)

    good = json.dumps({"s": "x", "i": 0}, separators=(",", ":"), ensure_ascii=False).encode()
    stream = frame(b"") + frame(good) + frame(b"not json") + frame(good, corrupt=True)
    d = FrameDecoder()
    events = d.feed(stream)
    check(events[0] == ["bad_body", 0], f"空正文不是 JSON，应为 bad_body: {events[0]!r}")
    check(events[1] == ["ok", 1, "x"], f"好帧事件不符: {events[1]!r}")
    check(events[2] == ["bad_body", 2], f"坏正文事件不符: {events[2]!r}")
    check(events[3] == ["bad_crc", 3], f"坏 CRC 事件不符: {events[3]!r}")
    check(len(events) == 4, f"事件数 {len(events)} != 4")
    check(d.ordinal == 4, f"每种帧都占序号，序号应为 4，实际 {d.ordinal}")


# --------------------------------------------------------------------- 驱动
def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("-k", "--filter", default=None, help="只跑名字含该子串的用例")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args(argv)

    for fn in CASES:
        name = fn._case_name
        if args.filter and args.filter not in name:
            _skipped.append(name)
            continue
        try:
            fn()
        except Exception:
            _failures.append(name)
            print(f"FAIL  {name}")
            traceback.print_exc(limit=3)
        else:
            _passed.append(name)
            print(f"ok    {name}" if args.verbose else f"ok    {name}")

    print()
    print(f"通过 {len(_passed)} / 共 {len(_passed) + len(_failures)}"
          + (f"，跳过 {len(_skipped)}" if _skipped else ""))
    if _failures:
        print("失败: " + ", ".join(_failures))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
