"""AI-024 本地测试入口
=====================

用法::

    /Users/.../runtime/bin/python -I run_tests.py [-v]

覆盖的公开约定
--------------
1. **样例流**：流首 48 字节、第一项发布事件 ``[0, 266]``、总事件数 45，
   事件种类/值/次序与 ``fixture.fixture(13)`` 逐项一致。
2. **分段无关**：逐字节、二进制碎片、随机分块、整块等喂法得到同一序列。
3. **独立时限**：对每一个字节前缀，交付的事件恰好等于“该前缀内已闭合的
   差值”集合（欠发 0、多发 0）；上游停顿期间不产生额外事件。
4. **中断恢复**：在每一个字节位置取快照（≤256 字节），只用“快照 + 余下
   输入”重建后事件序列与整条流一致，且已发布事件不重发。
5. **八波串联**：seed 递增的八个完整波次整流连续，任意字节处迁移不重发。
6. **合成边界**：空负载、多字节长度、10 字节差值、负锚点、零差值、
   通道来回切换、差值末字节才成熟、负载在差值中间结束要报错。
7. **恢复资料健壮性**：截断 / 篡改 / 越界必须被拒绝。
"""

from __future__ import annotations

import os
import random
import struct
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import fixture as fixture_mod  # noqa: E402
import timestream as ts  # noqa: E402

FAILURES = []
CHECKS = 0
MAX_SNAPSHOT = 0
TIMINGS = {}


def check(cond, message):
    global CHECKS
    CHECKS += 1
    if not cond:
        raise AssertionError(message)


def eq(actual, expected, message):
    global CHECKS
    CHECKS += 1
    if actual != expected:
        raise AssertionError(
            "%s\n  expected: %r\n  actual:   %r" % (message, expected, actual)
        )


def note_snapshot(blob):
    global MAX_SNAPSHOT
    if len(blob) > MAX_SNAPSHOT:
        MAX_SNAPSHOT = len(blob)
    check(len(blob) <= 256, "快照 %d 字节超过 256 上限" % len(blob))


# ---------------------------------------------------------------------------
# 参考实现：独立的整块解析，同时记录每个事件“闭合”在哪个字节之后
# ---------------------------------------------------------------------------

def _read_uvarint(buf, pos):
    value = 0
    shift = 0
    while True:
        b = buf[pos]
        pos += 1
        value |= (b & 0x7F) << shift
        shift += 7
        if not b & 0x80:
            return value, pos


def reference(buf):
    """返回 (events, closed_at)；closed_at[i] 是第 i 项事件闭合后的字节数。"""
    events = []
    closed_at = []
    pos = 0
    while pos < len(buf):
        chan = buf[pos]
        pos += 1
        anchor = struct.unpack_from("<i", buf, pos)[0]
        pos += 4
        length, pos = _read_uvarint(buf, pos)
        end = pos + length
        if end > len(buf):
            raise ValueError("reference: truncated payload")
        while pos < end:
            raw, pos = _read_uvarint(buf, pos)
            anchor += (raw >> 1) ^ -(raw & 1)
            events.append([chan, anchor])
            closed_at.append(pos)
    if pos != len(buf):
        raise ValueError("reference: trailing bytes")
    return events, closed_at


def matured_stream_prefix(buf, prefix_len):
    """同一参考判定，但允许 buf 在 prefix_len 之后继续（八波整流用）。"""
    events, closed_at = reference(buf)
    return [e for e, end in zip(events, closed_at) if end <= prefix_len]


def matured_prefix(buf, prefix_len):
    """参考判定的“前缀内已成熟事件”。"""
    events, closed_at = reference(buf)
    return [e for e, end in zip(events, closed_at) if end <= prefix_len]


# ---------------------------------------------------------------------------
# 编码辅助：用于合成边界流
# ---------------------------------------------------------------------------

def uvarint(n):
    out = bytearray()
    while n >= 0x80:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    out.append(n)
    return bytes(out)


def svarint(v):
    return uvarint(2 * v if v >= 0 else -2 * v - 1)


def container(chan, anchor, deltas):
    payload = b"".join(svarint(d) for d in deltas)
    return bytes([chan]) + struct.pack("<i", anchor) + uvarint(len(payload)) + payload


def build_wave(seed):
    """与 fixture.fixture(seed) 等效的字节流 + 期望事件（取自 fixture 本身）。"""
    parts = fixture_mod.fixture(seed)
    raw = b"".join(r for r, _ in parts)
    expected = [list(e) for _, evs in parts for e in evs]
    return raw, expected


# ---------------------------------------------------------------------------
# 测试
# ---------------------------------------------------------------------------

def test_sample():
    parts = fixture_mod.fixture(13)
    raw = b"".join(r for r, _ in parts)
    sample_hex = (
        "0009010000070203ac029f01000129010000070203ac029f010202bd020000070203ac"
        "029f010403a3030000070203ac"
    )
    check(len(bytes.fromhex(sample_hex)) == 48, "样例十六进制应为 48 字节")
    check(raw.startswith(bytes.fromhex(sample_hex)), "流首 48 字节与样例不符")

    expected = [list(e) for _, evs in parts for e in evs]
    eq(len(expected), 45, "样例总事件数")

    dec = ts.TimestampDecoder()
    got = dec.feed(raw)
    eq(got[:1], [[0, 266]], "第一项发布事件")
    eq(got, expected, "整块喂入的事件序列")

    # 再喂一次相同字节不应重发（同一实例不缓存历史事件）
    eq(dec.feed(b""), [], "空块不产生事件")
    check(dec.state["phase"] == "channel", "整条流结束后应回到等待新容器")


def test_chunking_invariance():
    raw, expected = build_wave(13)

    rng = random.Random(7)
    got = ts.TimestampDecoder().feed(raw)
    eq(got, expected, "整块喂入")

    got = []
    dec = ts.TimestampDecoder()
    for b in raw:
        got += dec.feed(bytes([b]))
    eq(got, expected, "逐字节喂入")

    got = []
    dec = ts.TimestampDecoder()
    for pos in range(0, len(raw), 2):
        got += dec.feed(raw[pos:pos + 2])
    eq(got, expected, "两字节喂入")

    got = []
    dec = ts.TimestampDecoder()
    pos = 0
    while pos < len(raw):
        n = rng.randrange(1, 9)
        got += dec.feed(raw[pos:pos + n])
        pos += n
    eq(got, expected, "随机分块喂入")

    # 只看长度模式，内容已由上面覆盖；此处专测长度边界
    got = []
    dec = ts.TimestampDecoder()
    pos = 0
    for n in (3, 1, 17, 2, 40, 1, 1, 500, 7):
        if pos >= len(raw):
            break
        got += dec.feed(raw[pos:pos + n])
        pos += n
    got += dec.feed(raw[pos:])
    eq(got, expected, "大小块混杂喂入")

    # bytes-like 输入
    eq(ts.TimestampDecoder().feed(bytearray(raw)), expected, "bytearray 输入")
    eq(ts.TimestampDecoder().feed(memoryview(raw)), expected, "memoryview 输入")
    eq(ts.TimestampDecoder().feed(memoryview(raw).cast("B")), expected,
       "B 格式 memoryview 输入")


def test_independent_deadline():
    """每个字节前缀：交付事件恰好等于已成熟集合，不多不少。"""
    raw, expected = build_wave(13)

    for plen in range(len(raw) + 1):
        dec = ts.TimestampDecoder()
        got = dec.feed(raw[:plen])
        eq(got, matured_prefix(raw, plen), "前缀 %d 字节处的成熟事件" % plen)

    # 上游停顿：喂到某个中间位置后反复空喂，不得冒出新事件
    dec = ts.TimestampDecoder()
    first = dec.feed(raw[:61]) + dec.feed(raw[:61][:0])
    eq(first, matured_prefix(raw, 61), "停顿期间交付的仍只是已成熟事件")
    eq(dec.feed(b""), [], "停顿期间不得多发事件")
    eq(dec.feed(b""), [], "停顿期间不得多发事件（第二次）")

    # 同一实例分批到齐 vs 一次到齐，累计序列一致
    dec = ts.TimestampDecoder()
    total = []
    for i in range(len(raw)):
        total += dec.feed(raw[i:i + 1])
    eq(total, expected, "逐字节累计与整块一致")


def test_resume_every_byte():
    raw, expected = build_wave(13)

    for cut in range(len(raw) + 1):
        dec = ts.TimestampDecoder()
        published = dec.feed(raw[:cut])
        blob = dec.snapshot()
        note_snapshot(blob)

        dec2 = ts.TimestampDecoder.restore(blob)
        rest = dec2.feed(raw[cut:])

        # 不重发：恢复后的事件必须紧接已发布序列
        eq(published + rest, expected, "在 %d 字节处恢复后的事件序列" % cut)
        # 快照既可序列化为 bytes，也能走十六进制
        eq(ts.TimestampDecoder.restore_hex(dec.snapshot_hex()).feed(raw[cut:]),
           rest, "十六进制恢复资料在 %d 字节处等价" % cut)


def test_resume_mid_multibyte_delta():
    """读端停在多字节差值中间：恢复后不得重发刚刚可见的时刻。"""
    # 差值 [300, 5] 的 300 需要两字节；在第二个字节到达前取快照。
    raw = container(4, 0, [300, 5])
    first = svarint(300)
    check(len(first) == 2, "构造用例应有 2 字节差值")
    cut = 1 + 4 + 1 + 1  # channel + anchor + plen + 第一个字节
    head = raw[:cut]

    dec = ts.TimestampDecoder()
    eq(dec.feed(head), [], "差值中间不得发布")
    blob = dec.snapshot()
    note_snapshot(blob)
    dec2 = ts.TimestampDecoder.restore(blob)
    eq(dec2.state["partial_bytes"], 1, "恢复资料应保留未闭合差值的半个字节")

    got = dec2.feed(raw[cut:])
    eq(got, [[4, 300], [4, 305]], "恢复后的事件序列")

    # 恢复后再次恢复，仍不重发
    dec3 = ts.TimestampDecoder()
    head_events = dec3.feed(raw[:cut + 1])
    eq(head_events, [[4, 300]], "第一个差值末字节到达即发布")
    blob2 = dec3.snapshot()
    note_snapshot(blob2)
    dec4 = ts.TimestampDecoder.restore(blob2)
    eq(dec4.feed(raw[cut + 1:]), [[4, 305]], "恢复后只发后续事件，不重发 300")


def test_eight_waves():
    rng = random.Random(2024)
    stream = b""
    expected = []
    waves = []
    for w in range(8):
        raw, evs = build_wave(13 + w)
        waves.append((len(stream), raw, evs))
        stream += raw
        expected += evs
    eq(len(expected), 360, "八波总事件数")

    eq(ts.TimestampDecoder().feed(stream), expected, "八波整流事件序列")

    # 任意字节处迁移
    for cut in sorted(rng.sample(range(len(stream) + 1), 80)) + [0, len(stream)]:
        dec = ts.TimestampDecoder()
        head = dec.feed(stream[:cut])
        blob = dec.snapshot()
        note_snapshot(blob)
        dec2 = ts.TimestampDecoder.restore(blob)
        tail = dec2.feed(stream[cut:])
        eq(head + tail, expected, "八波在 %d 字节处迁移" % cut)
        # 不重发：快照前已成熟的项数必须与 head 长度相同
        check(len(head) == len(matured_stream_prefix(stream, cut)),
              "迁移点 %d 的事件计数不守恒" % cut)

    # 每 500 字节迁一次实例，序号整流连续
    published = []
    dec = ts.TimestampDecoder()
    pos = 0
    hops = 0
    while pos < len(stream):
        n = min(500, len(stream) - pos)
        published += dec.feed(stream[pos:pos + n])
        pos += n
        if pos < len(stream):
            dec = ts.TimestampDecoder.restore(dec.snapshot())
            hops += 1
    eq(published, expected, "八波分段迁移的事件序列")
    check(hops >= 1, "应当至少迁移一次")

    # 波次边界恰好也是迁移点
    for start, raw, evs in waves:
        cut = start
        dec = ts.TimestampDecoder()
        head = dec.feed(stream[:cut])
        blob = dec.snapshot()
        note_snapshot(blob)
        tail = ts.TimestampDecoder.restore(blob).feed(stream[cut:])
        eq(head + tail, expected, "波次边界 %d 处迁移" % cut)


def test_synthetic_edges():
    # 空负载容器
    eq(ts.decode(container(3, 100, [])), [], "空负载不产生事件")

    # 零差值、负锚点
    eq(ts.decode(container(0, -5, [0, 0, -1])), [[0, -5], [0, -5], [0, -6]],
       "零差值与负锚点")

    # 多字节 payload 长度：40 个差值、每差 5 字节 -> 200 字节负载
    deltas = [(i - 20) * 1234567 for i in range(40)]
    raw = container(7, 0, deltas)
    check(len(raw) - 7 > 127, "合成流应触发多字节 payload 长度")
    acc = 0
    exp = []
    for d in deltas:
        acc += d
        exp.append([7, acc])
    eq(ts.decode(raw), exp, "多字节 payload 长度")

    # 10 字节差值（64 位边界以内）
    big = (1 << 62) - 1
    eq(ts.decode(container(1, 0, [big, -big])), [[1, big], [1, 0]], "超大差值")

    # 通道来回切换：每次按新容器的锚点计数
    raw = (container(5, 10, [1, -2]) + container(2, 1000, [7])
           + container(5, 50, [-50]))
    eq(ts.decode(raw), [[5, 11], [5, 9], [2, 1007], [5, 0]],
       "通道切换按新锚点计数")

    # 事件在差值末字节处即刻发布
    raw = container(0, 0, [7])
    dec = ts.TimestampDecoder()
    eq(dec.feed(raw[:-1]), [], "末字节未到不得发布")
    eq(dec.feed(raw[-1:]), [[0, 7]], "末字节到达立即发布")

    # 长负载：中间的差值一旦闭合就发布，不等负载结束
    raw = container(2, 0, list(range(1, 30)))
    # 按参考实现算出第一个差值的闭合位置
    _, closed_at = reference(raw)
    dec = ts.TimestampDecoder()
    eq(dec.feed(raw[:closed_at[0]]), [[2, 1]], "负载中途只发布已闭合的差值")
    acc = 1
    rest_exp = []
    for v in range(2, 30):
        acc += v
        rest_exp.append([2, acc])
    eq(dec.feed(raw[closed_at[0]:]), rest_exp, "负载余下部分继续发布")

    # 同一容器内差值为负时锚点回退
    eq(ts.decode(container(9, 1000, [-1000, -1])), [[9, 0], [9, -1]],
       "差值可负，绝对时刻可回退")


def test_malformed_streams():
    # 负载字节数用尽但差值未闭合
    bad = bytes([0]) + struct.pack("<i", 0) + uvarint(2) + b"\x80\x80"
    try:
        ts.TimestampDecoder().feed(bad)
    except ts.DecodeError:
        pass
    else:
        raise AssertionError("负载在差值中间结束时未报错")

    # 差值 varint 超长（11 字节未闭合）
    bad = bytes([0]) + struct.pack("<i", 0) + uvarint(19) + b"\x80" * 11 + b"\x00" * 8
    try:
        ts.TimestampDecoder().feed(bad)
    except ts.DecodeError:
        pass
    else:
        raise AssertionError("超长差值 varint 未报错")

    # 负载长度 varint 超长
    bad = bytes([0]) + struct.pack("<i", 0) + b"\x80" * 11
    try:
        ts.TimestampDecoder().feed(bad)
    except ts.DecodeError:
        pass
    else:
        raise AssertionError("超长负载长度 varint 未报错")


def test_snapshot_rejects_garbage():
    dec = ts.TimestampDecoder()
    dec.feed(container(0, 10, [300, 2, 3])[:8])  # 停在多字节差值中间
    blob = dec.snapshot()
    eq(ts.TimestampDecoder.restore(blob).state, dec.state, "往返状态一致")

    bad_blobs = [
        b"",
        blob[:-1],
        blob + b"\x00",
        bytes([blob[0] ^ 0xFF]) + blob[1:],
        blob[:4] + bytes([blob[4] ^ 0x01]) + blob[5:],
        blob[:-1] + bytes([blob[-1] ^ 0x80]),
        b"\x54" * 300,
    ]
    for bad in bad_blobs:
        try:
            ts.TimestampDecoder.restore(bad)
        except (ts.DecodeError, ValueError):
            continue
        raise AssertionError("非法恢复资料未被拒绝: %r" % bad[:24])


def test_fixture_maturity_markers():
    """按 fixture 自带的分段判定：每段末字节处恰好成熟该段标注的事件。"""
    for seed in (13, 14, 15, 20, 99):
        parts = fixture_mod.fixture(seed)
        buf = b""
        expected = []
        for raw, events in parts:
            if not raw:
                continue
            buf += raw
            expected += [list(e) for e in events]
            dec = ts.TimestampDecoder()
            got = dec.feed(buf)
            eq(len(got), len(expected), "seed %d 在 %d 字节处的事件条数" % (seed, len(buf)))
            eq(got[-len(events):] if events else [],
               [list(e) for e in events],
               "seed %d 在 %d 字节处新成熟的事件" % (seed, len(buf)))
            eq(got, expected, "seed %d 在 %d 字节处的全部成熟事件" % (seed, len(buf)))


def test_fuzz_against_reference():
    """随机合成流 × 随机分块 × 随机迁移点，对照独立参考实现。"""
    rng = random.Random(424242)
    for case in range(200):
        ncont = rng.randrange(1, 5)
        buf = b""
        for _ in range(ncont):
            chan = rng.randrange(0, 4)
            anchor = rng.randrange(-10000, 10000)
            deltas = [rng.choice([
                0, 1, -1, 63, -64, 64, -65,
                rng.randrange(-(1 << 20), 1 << 20),
                rng.randrange(-(1 << 40), 1 << 40),
            ]) for _ in range(rng.randrange(0, 6))]
            buf += container(chan, anchor, deltas)

        ref_events, closed_at = reference(buf)

        # 随机分块
        got = []
        dec = ts.TimestampDecoder()
        pos = 0
        while pos < len(buf):
            n = rng.randrange(1, 12)
            got += dec.feed(buf[pos:pos + n])
            pos += n
        eq(got, ref_events, "fuzz case %d 随机分块" % case)

        # 随机迁移点：快照 -> 新实例 -> 余下输入，且不重发
        cut = rng.randrange(0, len(buf) + 1)
        dec = ts.TimestampDecoder()
        head = dec.feed(buf[:cut])
        blob = dec.snapshot()
        note_snapshot(blob)
        tail = ts.TimestampDecoder.restore(blob).feed(buf[cut:])
        eq(head + tail, ref_events, "fuzz case %d 在 %d 字节处迁移" % (case, cut))
        check(len(head) == sum(1 for end in closed_at if end <= cut),
              "fuzz case %d 迁移点事件计数不守恒" % case)

        # 独立时限：任意前缀的成熟集合
        for _ in range(5):
            plen = rng.randrange(0, len(buf) + 1)
            eq(ts.TimestampDecoder().feed(buf[:plen]),
               [e for e, end in zip(ref_events, closed_at) if end <= plen],
               "fuzz case %d 前缀 %d 字节的成熟事件" % (case, plen))


def test_snapshot_worst_case_size():
    """最坏情况下的恢复资料长度：满幅锚点 + 超长负载长度 + 9 字节半截差值。"""
    # 人工构造头部：channel + int32 最小值 + 10 字节 payload 长度 varint，
    # 再补 9 个带续位的差值字节（差值始终未闭合）。
    header = bytes([255]) + struct.pack("<i", -(1 << 31)) + b"\x80" * 9 + b"\x7f"
    raw = header + b"\x80" * 9
    dec = ts.TimestampDecoder()
    eq(dec.feed(raw), [], "半截差值不得发布")
    eq(dec.state["partial_bytes"], 9, "应停在 9 字节的半截差值上")
    blob = dec.snapshot()
    note_snapshot(blob)
    print("      最坏情况快照: %d 字节（上限 256）" % len(blob))
    eq(ts.TimestampDecoder.restore(blob).state, dec.state, "最坏情况往返状态一致")

    # 载荷长度取 varint 上限也要能装进 256 字节
    header = bytes([0]) + struct.pack("<i", -(1 << 31)) + b"\xff" * 9 + b"\x7f"
    dec = ts.TimestampDecoder()
    dec.feed(header)
    blob = dec.snapshot()
    note_snapshot(blob)
    eq(ts.TimestampDecoder.restore(blob).state, dec.state, "超长载荷长度往返一致")

    # 对照：理论最大值
    theoretical = 4 + 5 + 10 + 1 + 9 + 4
    check(MAX_SNAPSHOT <= theoretical, "实测快照长度超出理论上界")
    check(theoretical <= 256, "理论最坏情况超过 256 字节预算")


def test_throughput():
    """资源读数：解码吞吐（仅作记录，不作为失败条件）。"""
    raw, expected = build_wave(13)
    n = max(1, 200_000 // max(1, len(raw)))
    stream = raw * n
    t0 = time.perf_counter()
    got = ts.TimestampDecoder().feed(stream)
    dt = time.perf_counter() - t0
    eq(len(got), len(expected) * n, "大流事件条数")
    TIMINGS["throughput"] = len(stream) / dt if dt else 0.0
    print("      %d 字节 / %.1f ms = %.1f MB/s"
          % (len(stream), dt * 1000, (len(stream) / dt) / 1e6 if dt else 0.0))


# ---------------------------------------------------------------------------
# 运行
# ---------------------------------------------------------------------------

def main(argv):
    tests = [
        ("样例流", test_sample),
        ("分段无关", test_chunking_invariance),
        ("fixture 成熟标记", test_fixture_maturity_markers),
        ("独立时限", test_independent_deadline),
        ("逐字节中断恢复", test_resume_every_byte),
        ("多字节差值中断", test_resume_mid_multibyte_delta),
        ("八波串联", test_eight_waves),
        ("合成边界", test_synthetic_edges),
        ("随机对照", test_fuzz_against_reference),
        ("快照最坏情况", test_snapshot_worst_case_size),
        ("吞吐读数", test_throughput),
        ("非法流", test_malformed_streams),
        ("恢复资料校验", test_snapshot_rejects_garbage),
    ]
    verbose = "-v" in argv
    failed = 0
    t_all = time.perf_counter()
    for name, fn in tests:
        t0 = time.perf_counter()
        try:
            fn()
            dt = time.perf_counter() - t0
            TIMINGS[name] = dt
            print("ok   %-16s %7.1f ms" % (name, dt * 1000))
        except Exception as exc:  # noqa: BLE001
            failed += 1
            TIMINGS[name] = None
            print("FAIL %-16s %s" % (name, exc))
            if verbose:
                traceback.print_exc()
    total = time.perf_counter() - t_all

    # 资源读数：快照大小是本题的硬约束（≤256 字节）
    print("")
    print("最大恢复资料: %d 字节（上限 256）" % MAX_SNAPSHOT)
    print("检查项: %d，测试: %d，失败: %d，总耗时: %.1f ms"
          % (CHECKS, len(tests), failed, total * 1000))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
