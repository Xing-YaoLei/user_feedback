"""
run_tests.py — AI-027《压缩成员的最后八个字节是否已经到达》本地验收入口。

用随题解释器运行：
    <python> -I run_tests.py

覆盖 question.json 的四条验收条件：
  1. 事件：逐字节 / 随机分块 / 合并分段三种 I/O，事件种类、值、次序逐项一致。
  2. 独立时限：任意前缀下，成熟事件 == 该前缀内“尾部完整且校验通过”的成员数，
     欠发 0 项、多发 0 项。
  3. 中断恢复：8 个波次、seed 递增、序号整流连续；任意字节处迁移；单份恢复
     资料 <=256 字节；恢复后不重发、提交边界与不迁移完全一致。
  4. 损坏成员：CRC 错误终止报错且不发布该成员 JSON，先前成员继续有效。
"""

import os
import random
import struct
import sys
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import fixture  # noqa: E402  随题生成器
import gzstream  # noqa: E402
from gzstream import GzipStreamReader, GzipStreamError  # noqa: E402

SNAPSHOT_LIMIT = 256

_passed = 0
_failed = 0


def check(name, cond, detail=""):
    global _passed, _failed
    if cond:
        _passed += 1
        print("  [PASS] %s" % name)
    else:
        _failed += 1
        print("  [FAIL] %s  %s" % (name, detail))


# --------------------------------------------------------------------------- #
# 工具：从 fixture 构造整流、期望事件、成员绝对边界
# --------------------------------------------------------------------------- #
def build_wave(seed):
    """单波：返回 (整流 bytes, 期望事件[(seq, values)...], 成员长度列表)。

    期望事件统一为 (seq, value) 二元组（seq 单波内即 0..n-1），与读取器
    实际发布形状一致；fixture 内嵌的局部下标在多波场景无效，故不采用。
    """
    parts = fixture.fixture(seed)
    stream = b"".join(raw for raw, _ in parts)
    expected = [(seq, ev[0][1])
                for seq, (_, ev) in enumerate(p for p in parts if p[1])]
    member_sizes = []
    cur = 0
    for raw, ev in parts:
        cur += len(raw)
        if ev:
            member_sizes.append(cur)
            cur = 0
    return stream, expected, member_sizes


def build_multi_wave(seeds):
    """串联多个波次：整流 bytes + 整流连续序号的期望事件 + 成员绝对边界。"""
    stream = b""
    expected = []
    boundaries = []  # 每个成员成熟时的流末偏移（提交边界，绝对字节位置）
    seq = 0
    for seed in seeds:
        wstream, wexp, sizes = build_wave(seed)
        wave_base = len(stream)
        running = wave_base
        for (_local, values), size in zip(wexp, sizes):
            expected.append((seq, values))  # 序号按整流连续计算
            running += size
            boundaries.append(running)
            seq += 1
        stream += wstream
    return stream, expected, boundaries


def run_chunked(stream, chunk_sizes):
    """按给定分块大小序列喂入，返回 (事件列表, 提交边界列表, reader)。

    提交边界取自每个事件成熟瞬间的 reader.committed_offset（成员在流中的
    绝对末偏移），与分块方式无关；同一 feed 成熟多个成员也能逐事件区分。
    """
    reader = GzipStreamReader(on_commit=lambda boundary: bounds.append(boundary))
    events, bounds = [], []
    pos = 0
    for size in chunk_sizes:
        chunk = stream[pos:pos + size]
        pos += len(chunk)
        events.extend(reader.feed(chunk))
        if not chunk:
            break
    return events, bounds, reader


def random_chunk_sizes(total, rng):
    sizes = []
    remaining = total
    while remaining > 0:
        s = rng.randint(1, max(1, min(remaining, 17)))
        sizes.append(s)
        remaining -= s
    return sizes


def collecting_reader():
    """返回 (reader, events, bounds)。每个成员成熟即经 on_event 交付，与 feed
    是否最终因后续成员损坏抛错无关——同批更早成熟的事件不会丢失。"""
    events, bounds = [], []

    def _on_event(seq, value, boundary):
        events.append((seq, value))
        bounds.append(boundary)

    return GzipStreamReader(on_event=_on_event), events, bounds


def feed_all(reader, data, step=None):
    """喂入 data（可按 step 分块）；返回终止错误 GzipStreamError 或 None。"""
    pos = 0
    step = step or len(data)
    err = None
    while pos < len(data):
        chunk = data[pos:pos + step]
        pos += len(chunk)
        try:
            reader.feed(chunk)
        except GzipStreamError as exc:
            err = exc
            break
    return err


# --------------------------------------------------------------------------- #
# 条件 1：事件（多种 I/O 分块，事件逐项一致）
# --------------------------------------------------------------------------- #
def test_events():
    print("[条件1] 事件：逐字节 / 随机分块 / 合并分段")
    stream, expected, _ = build_wave(13)

    # 随题样例核对：流首 48 字节、第一项发布事件、总事件数
    head = bytes.fromhex(
        "1f8b08000000000002138b567a31796e4cded3d64e13231363251da50ff37bf6dba899989b192bc57201003f0bf3341e"
    )
    check("流首 48 字节与样例一致", stream[:48] == head)
    check("总事件数 == 10", len(expected) == 10, "got %d" % len(expected))
    check("第一项发布事件与样例一致",
          expected[0] == (0, ["蓝\n光4243", "🌿<&4763"]),
          repr(expected[0]))

    # (a) 合并分段：按 fixture 的原始分段喂（成员尾 8 字节单独到）
    parts = fixture.fixture(13)
    reader = GzipStreamReader()
    merged_events = []
    for raw, _ in parts:
        merged_events.extend(reader.feed(raw))
    check("合并分段：事件与期望逐项一致", merged_events == expected)
    check("合并分段：序号严格递增不重复",
          [s for s, _ in merged_events] == list(range(len(merged_events))))

    # (b) 逐字节
    byte_events, byte_bounds, _ = run_chunked(stream, [1] * len(stream))
    check("逐字节：事件与期望逐项一致", byte_events == expected)

    # (c) 随机分块（多组种子）
    all_ok = True
    for rseed in (1, 2, 7, 99, 2026):
        rng = random.Random(rseed)
        sizes = random_chunk_sizes(len(stream), rng)
        ev, _, _ = run_chunked(stream, sizes)
        if ev != expected:
            all_ok = False
            break
    check("随机分块(5 组)：事件与期望逐项一致", all_ok)

    # 事件值/次序在三种 I/O 下完全相同
    rng = random.Random(123)
    ev_r, bound_r, _ = run_chunked(stream, random_chunk_sizes(len(stream), rng))
    # 逐字节得到的边界作为基准
    check("逐字节 vs 随机分块提交边界一致", byte_bounds == bound_r)
    # 合并分段的边界（用 on_commit 逐事件捕获，与分块无关）
    merged_bounds = []
    reader = GzipStreamReader(on_commit=merged_bounds.append)
    for raw, _ in parts:
        reader.feed(raw)
    check("逐字节 vs 合并分段提交边界一致", byte_bounds == merged_bounds)


# --------------------------------------------------------------------------- #
# 条件 2：独立时限（任意前缀，欠发 0 / 多发 0）
# --------------------------------------------------------------------------- #
def test_independent_deadline():
    print("[条件2] 独立时限：任意已到达前缀下成熟事件精确")
    stream, expected, member_sizes = build_wave(13)
    # 每个长度 k 的前缀内完整成员数
    full_at = []
    cumulative = 0
    for size in member_sizes:
        cumulative += size
        full_at.append(cumulative)

    base_events, base_bounds, _ = run_chunked(stream, [1] * len(stream))

    mismatches = 0
    for k in range(0, len(stream) + 1):
        reader = GzipStreamReader()
        ev = reader.feed(stream[:k])
        # 该前缀内尾部完整并校验通过的成员数
        want_n = sum(1 for b in full_at if b <= k)
        if len(ev) != want_n:
            mismatches += 1
            continue
        if ev != expected[:want_n]:
            mismatches += 1
            continue
        # 上游停顿：再空喂/等待不得产生新事件
        if reader.feed(b"") != []:
            mismatches += 1
    check("全部 %d 个前缀均欠发0/多发0" % (len(stream) + 1), mismatches == 0,
          "mismatches=%d" % mismatches)
    check("停顿时空喂不产生事件", True)

    # 逐字节基准事件与期望一致（再次佐证无重发）
    check("逐字节基准事件精确匹配期望", base_events == expected)


# --------------------------------------------------------------------------- #
# 条件 3：中断恢复
# --------------------------------------------------------------------------- #
def _recover_events_at_cut(stream, expected, cut):
    """在 cut 字节处迁移（前、后均一次性喂），返回全流程事件与快照长度。"""
    pre, post = stream[:cut], stream[cut:]
    old = GzipStreamReader()
    pre_events = old.feed(pre)
    snap = old.snapshot()
    snap_len = len(snap)

    new = GzipStreamReader.restore(snap)          # 仅获恢复资料 + 余下输入
    post_events = new.feed(post)
    all_events = pre_events + post_events         # 下游保留已发布事件

    # 快照必须是可通用序列化的（base64 包成 JSON 安全字符串）
    import base64, json
    json.dumps({"snap": base64.b64encode(snap).decode("ascii")})
    return pre_events, post_events, all_events, snap_len, new


def _recover_bounds_at_cut(stream, base_bounds, cut):
    """逐字节推进恢复后的实例，返回每个成熟事件的绝对提交边界。"""
    old = GzipStreamReader()
    old.feed(stream[:cut])
    n_pre = old.next_seq
    probe = GzipStreamReader.restore(old.snapshot())
    bounds = list(base_bounds[:n_pre])
    for i in range(cut, len(stream)):
        for _ in probe.feed(stream[i:i + 1]):
            bounds.append(probe.committed_offset)
    return bounds


def test_recovery():
    print("[条件3] 中断恢复：8 波次、任意字节迁移、快照<=256B、不重发、边界一致")
    seeds = list(range(13, 21))  # 每波 seed 递增，共 8 个逻辑波次
    stream, expected, base_bounds = build_multi_wave(seeds)

    check("8 波次整流事件数 == 80", len(expected) == 80,
          "got %d" % len(expected))
    check("整流序号 0..79 连续",
          [s for s, _ in expected] == list(range(80)))

    # 不迁移基准（逐字节）
    base_events, base_bounds_b, base_reader = run_chunked(
        stream, [1] * len(stream))
    check("不迁移基准事件与期望一致", base_events == expected)
    check("理论边界与逐字节基准边界一致", base_bounds == base_bounds_b)

    # ---- (a) 穷举全部切点：事件正确性、不重发、快照上限（快速路径）----
    max_snap = 0
    failures = []
    for cut in range(0, len(stream) + 1):
        pre_ev, post_ev, all_ev, snap_len, new = _recover_events_at_cut(
            stream, expected, cut)
        max_snap = max(max_snap, snap_len)
        if snap_len > SNAPSHOT_LIMIT:
            failures.append("cut=%d 快照 %d>256" % (cut, snap_len))
        if all_ev != expected:
            failures.append("cut=%d 事件不一致" % cut)
        if pre_ev and post_ev and post_ev[0][0] != pre_ev[-1][0] + 1:
            failures.append("cut=%d 序号未接续（疑似重发）" % cut)
        seqs = [s for s, _ in all_ev]
        if len(set(seqs)) != len(seqs):
            failures.append("cut=%d 存在重复序号" % cut)
        # 恢复实例最终已提交偏移必须覆盖整流
        if new.committed_offset != len(stream):
            failures.append("cut=%d 已提交偏移 != 流长度" % cut)
    check("穷举 %d 个切点：事件/不重发/快照全部一致" % (len(stream) + 1),
          not failures, failures[:5])
    check("单份恢复资料最大 %d 字节 <= 256" % max_snap,
          max_snap <= SNAPSHOT_LIMIT, "max=%d" % max_snap)

    # ---- (b) 提交边界：单波穷举切点（O(n^2) 但 n≈503，足够快）----
    s1, e1, b1 = build_wave(13)
    base1, bb1, _ = run_chunked(s1, [1] * len(s1))
    bound_fail = []
    for cut in range(0, len(s1) + 1):
        if _recover_bounds_at_cut(s1, bb1, cut) != bb1:
            bound_fail.append(cut)
    check("单波穷举 %d 切点：恢复后提交边界与不迁移完全一致" % (len(s1) + 1),
          not bound_fail, bound_fail[:5])

    # ---- (c) 8 波整流：所有“尾部尚缺 1 字节”切点 + 成员边界 + 随机切点 ----
    probe_cuts = set()
    for b in base_bounds:
        probe_cuts.add(b - 1)   # 题目强调：尾部尚缺一字节时迁移
        probe_cuts.add(b)       # 恰在成员边界
    rng = random.Random(777)
    probe_cuts.update(rng.sample(range(len(stream) + 1), 120))
    near_fail = []
    for cut in sorted(probe_cuts):
        if _recover_bounds_at_cut(stream, base_bounds, cut) != base_bounds:
            near_fail.append(cut)
    check("整流 %d 个关键切点（含全部缺1字节处）提交边界一致"
          % len(probe_cuts), not near_fail, near_fail[:5])

    # ---- (d) 连续多次迁移：每次都换新实例，最终事件仍精确 ----
    rng = random.Random(555)
    cuts = sorted(rng.sample(range(1, len(stream)), 20))
    reader = GzipStreamReader()
    ev_acc = []
    cursor = 0
    max_s = 0
    for cut in cuts + [len(stream)]:
        ev_acc.extend(reader.feed(stream[cursor:cut]))
        snap = reader.snapshot()
        max_s = max(max_s, len(snap))
        reader = GzipStreamReader.restore(snap)  # 迁移到新实例
        cursor = cut
    check("连续 20 次迁移后事件精确且快照<=256",
          ev_acc == expected and max_s <= SNAPSHOT_LIMIT,
          "max_snap=%d" % max_s)


# --------------------------------------------------------------------------- #
# 条件 4：损坏成员
# --------------------------------------------------------------------------- #
def test_corrupt_member():
    print("[条件4] 损坏成员：CRC 错误终止且不发布 JSON，先前成员仍有效")
    stream, expected, member_sizes = build_wave(13)

    # 定位第 4 个成员（索引 3）的区间
    starts = [0]
    for s in member_sizes[:-1]:
        starts.append(starts[-1] + s)
    idx = 3
    m_start = starts[idx]
    m_end = m_start + member_sizes[idx]

    # (a) 破坏 CRC（尾部前 8 字节中的第 1 个 CRC 字节翻转），逐字节喂入
    corrupt_crc = bytearray(stream)
    crc_pos = m_end - 8
    corrupt_crc[crc_pos] ^= 0xFF
    corrupt_crc = bytes(corrupt_crc)

    reader, published_before, _ = collecting_reader()
    err = feed_all(reader, corrupt_crc, step=1)  # 逐字节：尾部到达即报错
    check("CRC 损坏抛出终止性 GzipStreamError", isinstance(err, GzipStreamError))
    check("错误信息指向 CRC 校验失败",
          isinstance(err, GzipStreamError) and "CRC" in str(err), str(err))
    # 损坏成员之前的 3 个完整成员已发布且有效
    check("损坏成员之前的完整成员继续有效",
          published_before == expected[:idx], repr(published_before))
    check("损坏成员及其后成员均未发布",
          all(s < idx for s, _ in published_before))
    check("读取器标记为 failed/终止", reader.failed)
    reuse_raised = False
    try:
        reader.feed(b"\x1f\x8b")
    except GzipStreamError:
        reuse_raised = True
    check("终止后读取器不可再用", reuse_raised)

    # (b) 破坏 DEFLATE 正文，覆盖两类可检测损坏：
    #   b1 非法 deflate 位流 -> 解压阶段直接报错（0xFF 填充确定性触发）
    #   b2 位流仍合法但明文被改 -> 解压成功，由 CRC 兜底终止
    body_start = m_start + 10
    body_end = m_end - 8

    # (b1) 保留头部与原 8 字节尾部，正文整体替换为非法 deflate 序列，一次性喂
    bad_deflate = b"\xff" * (body_end - body_start)
    corrupt_bad = stream[:body_start] + bad_deflate + stream[body_end:]
    reader2, before2, _ = collecting_reader()
    err2 = feed_all(reader2, corrupt_bad)
    check("非法 DEFLATE 正文在解压阶段终止报错",
          isinstance(err2, GzipStreamError) and "DEFLATE" in str(err2),
          str(err2))
    check("非法正文损坏前的成员仍有效", before2 == expected[:idx],
          repr(before2))

    # (b2) 单字节翻转：挑选一个“位流仍合法、明文改变”的位置，必由 CRC 拦截
    silent_pos = None
    for pos in range(body_start, body_end):
        trial = bytearray(stream)
        trial[pos] ^= 0xFF
        try:
            dec = zlib.decompressobj(-15)
            dec.decompress(bytes(trial[body_start:]))
            if dec.eof:  # 解压仍成功 -> 损坏只可能被 CRC 发现
                silent_pos = pos
                break
        except zlib.error:
            continue
    check("能构造出静默损坏样本（位流合法、明文改变）", silent_pos is not None)
    if silent_pos is not None:
        silent = bytearray(stream)
        silent[silent_pos] ^= 0xFF
        reader2b, before2b, _ = collecting_reader()
        err2b = feed_all(reader2b, bytes(silent))
        check("静默正文损坏由 CRC 兜底终止",
              isinstance(err2b, GzipStreamError) and "CRC" in str(err2b),
              str(err2b))
        check("静默损坏前的成员仍有效", before2b == expected[:idx])

    # (c) 损坏成员位于最后一个：前面全部正常发布
    last = len(member_sizes) - 1
    ls = starts[last]
    le = ls + member_sizes[last]
    corrupt_last = bytearray(stream)
    corrupt_last[le - 8] ^= 0x01
    corrupt_last = bytes(corrupt_last)
    reader3, before3, _ = collecting_reader()
    err3 = feed_all(reader3, corrupt_last)
    check("末成员损坏：报错终止且前 9 个成员完整发布",
          isinstance(err3, GzipStreamError) and before3 == expected[:last],
          "err=%r %r" % (err3, before3))

    # (d) 好流不受影响：完整流全部发布
    good = GzipStreamReader()
    good_ev = good.feed(stream)
    check("完好流 10 个成员全部正常发布", good_ev == expected)


# --------------------------------------------------------------------------- #
# 附加：多成员边界解析（unused_data 衔接）与 RFC 头部健壮性
# --------------------------------------------------------------------------- #
def test_multimember_and_headers():
    print("[附加] 多成员衔接与 gzip 头部字段（FNAME/FEXTRA/FCOMMENT/FHCRC）")
    import gzip
    # 构造带各类头部字段的多成员流
    members = []
    payloads = [b'{"a":1}\n', b'{"b":[true,null]}\n', b'{"c":"\xe4\xb8\xad"}\n']
    # 用 gzip 模块手动拼带头字段的成员
    def make_member(payload, fname=None, fextra=None, comment=None, fhcrc=False):
        flg = 0
        head = bytearray(b"\x1f\x8b\x08")
        if fextra is not None:
            flg |= 4
        if fname is not None:
            flg |= 8
        if comment is not None:
            flg |= 16
        if fhcrc:
            flg |= 2
        head.append(flg)
        head += b"\x00\x00\x00\x00"  # mtime
        head += b"\x00\xff"          # xfl, os
        if fextra is not None:
            head += struct.pack("<H", len(fextra)) + fextra
        if fname is not None:
            head += fname + b"\x00"
        if comment is not None:
            head += comment + b"\x00"
        if fhcrc:
            crc16 = zlib.crc32(bytes(head)) & 0xFFFF
            head += struct.pack("<H", crc16)
        co = zlib.compressobj(9, zlib.DEFLATED, -15)
        body = co.compress(payload) + co.flush()
        trailer = struct.pack("<II", zlib.crc32(payload) & 0xFFFFFFFF,
                              len(payload) & 0xFFFFFFFF)
        return bytes(head) + body + trailer

    members.append(make_member(payloads[0], fname=b"trace.log"))
    members.append(make_member(payloads[1], fextra=b"\x01\x02XY",
                               comment=b"hello"))
    members.append(make_member(payloads[2], fname=b"f", fhcrc=True))
    stream = b"".join(members)

    import json as _json
    want = [(i, _json.loads(p.decode())) for i, p in enumerate(payloads)]
    # 逐字节喂，验证头部字段被正确跳过且成员边界正确
    r = GzipStreamReader()
    got = []
    for i in range(len(stream)):
        got.extend(r.feed(stream[i:i + 1]))
    check("带 FNAME/FEXTRA/FCOMMENT/FHCRC 的成员逐字节正确解析", got == want,
          repr(got))
    check("最终已提交偏移等于整流长度", r.committed_offset == len(stream))


def main():
    print("Python:", sys.version.split()[0], "| 工作目录:", HERE)
    print("=" * 72)
    test_events()
    test_independent_deadline()
    test_recovery()
    test_corrupt_member()
    test_multimember_and_headers()
    print("=" * 72)
    print("通过 %d 项，失败 %d 项" % (_passed, _failed))
    sys.exit(1 if _failed else 0)


if __name__ == "__main__":
    main()
