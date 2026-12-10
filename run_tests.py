#!/usr/bin/env python3
"""AI-028 本地测试入口：几乎长得像 MIME 边界的一行混进了二进制正文。

用题目指定的解释器运行（仅依赖 Python 3.11 标准库）::

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py
    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python -I run_tests.py   # 隔离模式亦可
    ... run_tests.py -k wave      # 只跑名字含 wave 的用例

所有断言都直接对着随题 ``fixture.py`` 的 ``(线上字节, 新增事件列表)`` 与
``question.json`` 的公开样例核对，不访问网络。覆盖的公开约定：

1. 样例：流首 48 字节十六进制、第一项事件 ``[0, 32, 3559596439]``、总事件 9。
2. 整流逐项一致：seed=13 的 9 个 ``[ID, 原始字节数, CRC32]`` 与 fixture 完全相同，
   并用独立的整缓冲参考解析器交叉核对；多 seed 扫描。
3. 成熟字节位置：逐字节扫描记录每个事件实际吐出的前缀长度，必须恰好等于
   fixture 中携带事件的那个 raw 分段的结束偏移（不提前、不滞后）。
4. 任意分块：逐字节 / 按 fixture 分段 / 一次性 / 100 组随机分块（含空块）。
5. 独立时限：字节到齐、上游仍开放时 9 项全部可读，空 feed 不多发；
   恰停在每个成熟字节 / 每个半截边界时状态可快照、可恢复。
6. 中断恢复（题目规定的多波形态）：相邻波次共用同一条普通分隔线
   ``\\r\\n--MIX\\r\\n``，仅全局末波使用关闭边界 ``\\r\\n--MIX--\\r\\n``；
   每波 ID 沿用该波样例 0..8。在整流每一个字节边界处快照 + 新实例恢复，
   事件序列与 ``want`` 逐项一致，且新实例产出的恰好是 ``want[已发布数:]``
   （前一段摘要绝不重发）；恢复资料始终 <= 512 字节。
7. 三组独立切分点共 187 次恢复（63+62+62），恢复后余下输入再随机分块。
8. 题目陷阱专项：``--MIX`` 后只差一个字符的各种近似整行全部按正文计入；
   真实边界在任意位置断开（含最后的 CRLF 停在 CR 后）都能跨半截边界恢复。
9. 大正文（20 万字节、含多个近似边界行）下 CRC/长度正确且快照仍 <= 512，
   证明状态有界是结构性质而非碰巧。
10. 恢复资料畸形校验、流级协议错误进入不可用态、bytes-like 入参类型。

退出码 0 表示全部通过。
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import random
import resource
import sys
import time
import traceback
import zlib

# 即使以 `python -I` 运行（脚本目录不在 sys.path 的常规位置），也显式加入本目录。
HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from fixture import fixture  # noqa: E402
from mimeboundary import (  # noqa: E402
    STATE_LIMIT,
    MAGIC,
    VERSION,
    PREAMBLE_LINE,
    BOUNDARY_ORDINARY,
    BOUNDARY_CLOSING,
    MimeBoundaryParser,
    ProtocolError,
    StateError,
    parse_stream,
    iter_events,
)

# ---------------------------------------------------------------- 公开样例常量

with open(os.path.join(HERE, "question.json"), encoding="utf-8") as _f:
    QUESTION = json.load(_f)

_SAMPLE = QUESTION["随题样例"]
SAMPLE_HEX = _SAMPLE["流首最多48字节_十六进制"]
SAMPLE_HEAD = bytes.fromhex(SAMPLE_HEX)          # 正好 48 字节
FIRST_EVENT = list(_SAMPLE["第一项发布事件"])     # [0, 32, 3559596439]
TOTAL_EVENTS = int(_SAMPLE["总事件数"])           # 9

SEED = 13
WAVE_SEEDS = [13, 14, 15, 16]
GROUP_MIGRATIONS = (63, 62, 62)                  # 合计 187，呼应出题校准

REPORT: dict = {}
CASES: list = []


def case(fn):
    CASES.append(fn)
    return fn


# --------------------------------------------------------------------- 工具函数

def wire_of(parts) -> bytes:
    return b"".join(raw for raw, _events in parts)


def expected_of(parts) -> list:
    """flatten fixture 的 ``(raw, [event, ...])`` 为事件序列。"""

    out: list = []
    for _raw, events in parts:
        out.extend(events)
    return out


def make_chunks(data: bytes, rng: random.Random, trials: int) -> list:
    """生成 ``trials`` 组随机分块，每组是 chunk 列表（偶发空块）。"""

    groups = []
    sizes = [1, 1, 2, 3, 5, 8, 13, 21, 37, 64, 128, 256, 1000]
    for _ in range(trials):
        chunks: list = []
        pos = 0
        while pos < len(data):
            if rng.random() < 0.12:
                chunks.append(b"")
            step = rng.choice(sizes)
            chunks.append(data[pos:pos + step])
            pos += step
        if rng.random() < 0.5:
            chunks.append(b"")
        groups.append(chunks)
    return groups


def feed_chunks(chunks, parser=None) -> list:
    p = parser or MimeBoundaryParser()
    out: list = []
    for chunk in chunks:
        out.extend(p.feed(chunk))
    return out


def build_shared_waves(seeds) -> "tuple[bytes, list]":
    """按验收条件构造多波流。

    每个 ``fixture(seed)`` 自带一个前导行和 9 段，且其第 9 段用关闭边界。
    本函数只保留各波的 ``ID`` 头与原始正文，重新接线：整条流只发一次
    前导行；相邻波次（含每波第 9 段之后）共用同一条普通分隔线
    ``\\r\\n--MIX\\r\\n``；只有全局最后一段使用关闭边界。期望事件直接取
    fixture 为各段计算的 ``[i, len(body), crc32(body)]``，ID 每波沿用 0..8。
    """

    wire = bytearray(PREAMBLE_LINE)
    want: list = []
    for wi, seed in enumerate(seeds):
        parts = fixture(seed)
        assert parts[0][0] == PREAMBLE_LINE
        j = 1
        for i in range(9):
            header = parts[j][0]
            body = parts[j + 1][0]
            delim = parts[j + 2][0]
            evs = parts[j + 2][1]
            j += 3
            assert header == f"ID: {i}\r\n\r\n".encode(), (seed, i, header)
            assert len(evs) == 1
            event = evs[0]
            assert event == [i, len(body), zlib.crc32(body) & 0xFFFFFFFF], (seed, i)
            # fixture 自身的边界形态：仅该波最后一段关闭。
            fixture_delim = BOUNDARY_CLOSING if i == 8 else BOUNDARY_ORDINARY
            assert delim == fixture_delim, (seed, i, delim.hex())

            is_global_last = wi == len(seeds) - 1 and i == 8
            wire += header
            wire += body
            wire += BOUNDARY_CLOSING if is_global_last else BOUNDARY_ORDINARY
            want.append(event)
    return bytes(wire), want


def reference_events(data: bytes) -> list:
    """独立的整缓冲参考实现：直接按规格 find 最早合法边界，不共享解析器逻辑。"""

    assert data.startswith(PREAMBLE_LINE)
    pos = len(PREAMBLE_LINE)
    events: list = []
    while True:
        header_end = data.index(b"\r\n\r\n", pos)
        header = data[pos:header_end]
        id_raw = header.split(b"ID:", 1)[1].strip()
        part_id = int(id_raw)
        body_start = header_end + 4

        at_ord = data.find(BOUNDARY_ORDINARY, body_start)
        at_close = data.find(BOUNDARY_CLOSING, body_start)
        candidates = [(p, "ord") for p in (at_ord,) if p >= 0]
        candidates += [(p, "close") for p in (at_close,) if p >= 0]
        assert candidates, "reference: no legal boundary"
        start, kind = min(candidates, key=lambda x: x[0])
        delim = BOUNDARY_ORDINARY if kind == "ord" else BOUNDARY_CLOSING
        body = data[body_start:start]
        events.append([part_id, len(body), zlib.crc32(body) & 0xFFFFFFFF])
        end = start + len(delim)
        if kind == "close":
            return events
        pos = end


def migrate_and_check(data: bytes, want: list, cut: int, rest_chunks=None) -> int:
    """在 ``cut`` 处快照迁移并核对；返回恢复资料长度。"""

    d = MimeBoundaryParser()
    published = d.feed(data[:cut])
    blob = d.snapshot()
    assert len(blob) <= STATE_LIMIT, f"cut={cut} 恢复资料 {len(blob)} > 512"

    # 序列化必须确定性，且恢复出的实例再次快照得到同一 blob。
    d2 = MimeBoundaryParser.restore(blob)
    assert d2.snapshot() == blob, f"cut={cut} 快照往返不一致"

    if rest_chunks is None:
        more = d2.feed(data[cut:])
    else:
        more = []
        for chunk in rest_chunks:
            more.extend(d2.feed(chunk))

    assert published + more == want, f"cut={cut} 迁移后事件序列不一致"
    # 已发布事件由下游保留；新实例只能产出剩余后缀，绝不重发旧摘要。
    assert more == want[len(published):], (
        f"cut={cut} 新实例产出 {len(more)} 项，应为 {len(want) - len(published)} 项（重发/漏发）"
    )
    return len(blob)


def random_rest_chunks(data: bytes, cut: int, rng: random.Random) -> list:
    rest = data[cut:]
    chunks: list = []
    pos = 0
    while pos < len(rest):
        step = rng.choice([1, 1, 2, 3, 5, 8, 13, 32])
        chunks.append(rest[pos:pos + step])
        pos += step
    return chunks


# ----------------------------------------------------------------------- 用例

@case
def test_public_sample_contract() -> None:
    """question.json 随题样例：48 字节流首、首事件、总事件数。"""

    data = wire_of(fixture(SEED))
    assert len(SAMPLE_HEAD) == 48, "样例十六进制应解码为 48 字节"
    assert data[:48] == SAMPLE_HEAD, "流首 48 字节与 question.json 样例不符"

    events = MimeBoundaryParser().feed(data)
    assert events[0] == FIRST_EVENT, f"第一项事件 {events[0]} != 公开样例 {FIRST_EVENT}"
    assert len(events) == TOTAL_EVENTS == 9, f"总事件数 {len(events)} != {TOTAL_EVENTS}"

    # 样例常量与 fixture 实际产出的首个事件也必须一致（两份原始材料互相对账）。
    parts = fixture(SEED)
    assert expected_of(parts)[0] == FIRST_EVENT
    REPORT["first_event_observed"] = events[0]
    REPORT["total_events_observed"] = len(events)
    print(f"    实际首事件 = {events[0]}；总事件 = {len(events)}；流长度 = {len(data)} 字节")


@case
def test_fixture_exact_seed13() -> None:
    """整流一次性解码必须与 fixture 逐事件逐项相同，并用独立参考解析器对账。"""

    parts = fixture(SEED)
    data = wire_of(parts)
    want = expected_of(parts)

    got = MimeBoundaryParser().feed(data)
    assert got == want, f"一次性解码事件不符:\n got={got}\n want={want}"

    # 结构对账：parts 布局为 [前导, (头, 正文, 边界+事件) × 9]。
    assert parts[0][0] == PREAMBLE_LINE
    j = 1
    for i in range(9):
        header, body_raw = parts[j][0], parts[j + 1][0]
        delim_raw, evs = parts[j + 2]
        assert header == f"ID: {i}\r\n\r\n".encode()
        assert evs == [[i, len(body_raw), zlib.crc32(body_raw) & 0xFFFFFFFF]]
        assert delim_raw == (BOUNDARY_CLOSING if i == 8 else BOUNDARY_ORDINARY)
        j += 3
    assert j == len(parts) == 28

    assert reference_events(data) == want, "独立参考解析器结果与 fixture 期望不符"


@case
def test_seed_sweep() -> None:
    """多个 seed 的 fixture 结构一致：整块、逐字节、随机分块都要等于其事件。"""

    rng = random.Random(20261211)
    for seed in range(0, 31):
        parts = fixture(seed)
        data = wire_of(parts)
        want = expected_of(parts)
        assert MimeBoundaryParser().feed(data) == want, f"seed={seed} 整块不符"
        assert reference_events(data) == want, f"seed={seed} 参考解析器不符"

        p = MimeBoundaryParser()
        byte_events: list = []
        for b in data:
            byte_events.extend(p.feed(bytes([b])))
        assert byte_events == want, f"seed={seed} 逐字节不符"

        for chunks in make_chunks(data, rng, 3):
            assert feed_chunks(chunks) == want, f"seed={seed} 随机分块不符"


@case
def test_maturity_byte_offsets() -> None:
    """事件必须恰在 fixture 事件分段的最后一个字节成熟，不提前也不延后。"""

    parts = fixture(SEED)
    data = wire_of(parts)

    marks: list = []
    offset = 0
    for raw, evs in parts:
        offset += len(raw)
        if evs:
            marks.append((offset, evs))  # offset = 该 raw 结束后的前缀长度
    assert len(marks) == TOTAL_EVENTS

    p = MimeBoundaryParser()
    emitted: list = []
    for pos in range(1, len(data) + 1):
        new = p.feed(data[pos - 1:pos])
        if new:
            emitted.append((pos, new))

    assert [pos for pos, _ in emitted] == [end for end, _ in marks], (
        f"成熟偏移不一致:\n emitted={[p for p, _ in emitted]}\n marks={[e for e, _ in marks]}"
    )
    for (pos, new), (end, want_evs) in zip(emitted, marks):
        assert pos == end
        assert new == want_evs, f"偏移 {pos} 处事件 {new} != {want_evs}"

    # 再按 fixture 自己的分段逐字节重放：每个 raw 分段除最后一字节外都不得产出，
    # 最后一字节返回的新事件批次必须恰好等于该分段挂载的 evs。
    p2 = MimeBoundaryParser()
    collected: list = []
    for raw, evs in parts:
        for k in range(len(raw) - 1):
            assert p2.feed(raw[k:k + 1]) == [], "事件在分段最后一字节之前提前成熟"
        batch = p2.feed(raw[-1:])
        assert batch == evs, f"分段 {raw.hex()[:40]}… 末字节批次 {batch} != 挂载事件 {evs}"
        collected.extend(batch)
    assert collected == expected_of(parts)
    REPORT["maturity_offsets"] = [end for end, _ in marks]


@case
def test_arbitrary_chunking() -> None:
    """逐字节 / fixture 分段 / 随机分块 / 空块交织，事件序列完全一致。"""

    parts = fixture(SEED)
    data = wire_of(parts)
    want = expected_of(parts)

    assert feed_chunks([bytes([b]) for b in data]) == want, "逐字节喂入不符"
    assert feed_chunks([raw for raw, _ in parts]) == want, "按 fixture 分段喂入不符"
    assert feed_chunks([data]) == want, "整块喂入不符"
    assert feed_chunks([b"", data, b""]) == want, "首尾空块不应影响结果"

    rng = random.Random(424242)
    for trial, chunks in enumerate(make_chunks(data, rng, 100)):
        assert feed_chunks(chunks) == want, f"随机分块 trial={trial} 不符"

    p = MimeBoundaryParser()
    assert p.feed(b"") == [] and p.feed(b"") == []
    assert p.feed(data[:10]) == []  # 前 10 字节仅到 ID 头中部
    assert p.feed(data[10:]) == want


@case
def test_idle_open_stream_completeness() -> None:
    """上游仍开放而停顿：已到达字节对应的成熟事件欠 0 多 0。"""

    parts = fixture(SEED)
    data = wire_of(parts)
    want = expected_of(parts)

    p = MimeBoundaryParser()  # 从不调用任何 close/EOF 语义
    events = p.feed(data)
    assert events == want, "字节全部到达后仍有事件未成熟（欠发）"
    assert p.feed(b"") == [], "停顿时重复空喂不应多发"
    assert p.snapshot() is not None

    # 恰停在每个成熟字节：该时刻之前的事件必须全部可读，且没有多余事件。
    offset = 0
    matured = 0
    for raw, evs in parts:
        offset += len(raw)
        if evs:
            q = MimeBoundaryParser()
            got = q.feed(data[:offset])
            matured += len(evs)
            assert len(got) == matured, f"停在偏移 {offset} 时事件数 {len(got)} != {matured}"
            assert got == want[:matured], f"停在偏移 {offset} 时事件序列不符"
            assert q.feed(b"") == []


@case
def test_resume_every_offset_fixture() -> None:
    """seed=13 整流每个字节边界都可迁移；资料 <=512；不重发。"""

    data = wire_of(fixture(SEED))
    want = expected_of(fixture(SEED))
    worst, worst_cut = 0, -1
    for cut in range(len(data) + 1):
        size = migrate_and_check(data, want, cut)
        if size > worst:
            worst, worst_cut = size, cut

    assert worst <= STATE_LIMIT, f"最坏恢复资料 {worst} > 512（cut={worst_cut}）"
    # 本设计只保留 10 字节边界后缀 + 增量 CRC，快照应远低于上限（留足余量）。
    assert worst <= 128, f"最坏恢复资料 {worst} 字节，距 512 上限余量不足"
    REPORT["fixture_exhaustive_cuts"] = len(data) + 1
    REPORT["fixture_worst_state_bytes"] = worst
    REPORT["fixture_worst_state_cut"] = worst_cut
    print(f"    逐偏移迁移 {len(data) + 1} 次；最大恢复资料 {worst} 字节（cut={worst_cut}，上限 {STATE_LIMIT}）")


@case
def test_resume_random_rest_chunking() -> None:
    """迁移后余下输入再按任意小块喂入，结果仍一致。"""

    data = wire_of(fixture(SEED))
    want = expected_of(fixture(SEED))
    rng = random.Random(777)
    for trial in range(80):
        cut = rng.randrange(len(data) + 1)
        d = MimeBoundaryParser()
        published = d.feed(data[:cut])
        blob = d.snapshot()
        d2 = MimeBoundaryParser.restore(blob)
        more = feed_chunks(random_rest_chunks(data, cut, rng), d2)
        assert published + more == want, f"trial={trial} cut={cut} 不符"
        assert more == want[len(published):], f"trial={trial} cut={cut} 重发/漏发"


@case
def test_shared_waves_contract() -> None:
    """多波形态：共享普通分隔线、末波关闭、ID 每波沿用 0..8。"""

    wire, want = build_shared_waves(WAVE_SEEDS)
    n_parts = len(WAVE_SEEDS) * 9
    assert len(want) == n_parts == 36

    # 线上结构断言：一个前导行；普通分隔 35 条；关闭边界恰 1 条且在流尾。
    assert wire.startswith(PREAMBLE_LINE)
    assert wire.count(BOUNDARY_CLOSING) == 1, "必须只有末波使用关闭边界"
    assert wire.endswith(BOUNDARY_CLOSING), "关闭边界必须位于整条多波流末尾"
    assert wire.count(BOUNDARY_ORDINARY) == n_parts - 1, "相邻波次应共用普通分隔线"

    assert [e[0] for e in want] == list(range(9)) * len(WAVE_SEEDS), "每波 ID 应沿用样例 0..8"

    assert MimeBoundaryParser().feed(wire) == want, "多波整块事件不符"
    byte_events: list = []
    p = MimeBoundaryParser()
    for b in wire:
        byte_events.extend(p.feed(bytes([b])))
    assert byte_events == want, "多波逐字节不符"
    assert reference_events(wire) == want, "多波独立参考解析器不符"

    rng = random.Random(909)
    for trial, chunks in enumerate(make_chunks(wire, rng, 30)):
        assert feed_chunks(chunks) == want, f"多波随机分块 trial={trial} 不符"

    REPORT["wave_bytes"] = len(wire)
    REPORT["wave_events"] = len(want)


@case
def test_resume_exhaustive_waves() -> None:
    """多波整流每一个字节边界处迁移，全部通过且状态 <=512。"""

    wire, want = build_shared_waves(WAVE_SEEDS)
    worst = 0
    for cut in range(len(wire) + 1):
        size = migrate_and_check(wire, want, cut)
        worst = max(worst, size)
    assert worst <= STATE_LIMIT
    assert worst <= 128
    REPORT["wave_exhaustive_cuts"] = len(wire) + 1
    REPORT["wave_worst_state_bytes"] = worst
    print(f"    多波逐偏移迁移 {len(wire) + 1} 次；最大恢复资料 {worst} 字节")


@case
def test_resume_three_groups_187() -> None:
    """三组独立切分点共 187 次恢复，恢复后剩余输入随机分块。"""

    wire, want = build_shared_waves(WAVE_SEEDS)
    total = 0
    for group, count in enumerate(GROUP_MIGRATIONS):
        rng = random.Random(1000 + group * 97)
        for _ in range(count):
            cut = rng.randrange(len(wire) + 1)
            d = MimeBoundaryParser()
            published = d.feed(wire[:cut])
            blob = d.snapshot()
            assert len(blob) <= STATE_LIMIT
            d2 = MimeBoundaryParser.restore(blob)
            more = feed_chunks(random_rest_chunks(wire, cut, rng), d2)
            assert published + more == want, f"group={group} cut={cut} 序列不符"
            assert more == want[len(published):], f"group={group} cut={cut} 重发"
            total += 1
    assert total == sum(GROUP_MIGRATIONS) == 187
    REPORT["restore_points_187"] = total


@case
def test_half_boundary_split_every_position() -> None:
    """9 条真实边界的每个断开位置（含最后 CRLF 停在 CR 后）都能恢复。"""

    data = wire_of(fixture(SEED))
    want = expected_of(fixture(SEED))

    # 由成熟偏移反推每条边界的起止（事件 i 对应的边界长度：末条关闭=11，余=9）。
    marks: list = []
    offset = 0
    part_no = -1
    for raw, evs in fixture(SEED):
        offset += len(raw)
        if evs:
            part_no += 1
            blen = len(BOUNDARY_CLOSING) if part_no == 8 else len(BOUNDARY_ORDINARY)
            marks.append((part_no, offset, blen))
    assert [m[0] for m in marks] == list(range(9))

    split_checks = 0
    for i, end, blen in marks:
        start = end - blen
        for k in range(1, blen):  # 边界已到 k 个字节、还差 blen-k 个
            cut = start + k
            d = MimeBoundaryParser()
            published = d.feed(data[:cut])
            # 第 i 段事件必须尚未成熟；此前 i 段应已发布。
            assert len(published) == i, f"part={i} k={k} 提前发布 {published}"
            blob = d.snapshot()
            assert len(blob) <= STATE_LIMIT, f"part={i} k={k} 状态 {len(blob)}>512"
            d2 = MimeBoundaryParser.restore(blob)
            more = d2.feed(data[cut:])
            assert published + more == want, f"part={i} k={k} 恢复后序列不符"
            assert more == want[i:], f"part={i} k={k} 新实例应只产出第 {i} 段及以后"
            split_checks += 1
    REPORT["half_boundary_split_checks"] = split_checks

    # 最苛刻的单点：普通边界最后一个 LF 未到，流恰好停在结尾 CR 之后。
    body = b"binary-tail-\xff\xfe\x00"
    stream = b"--MIX\r\nID: 3\r\n\r\n" + body + BOUNDARY_ORDINARY
    assert stream.endswith(b"\r\n")
    pause_cut = len(stream) - 1  # 去掉最后的 LF，留下结尾 CR
    d = MimeBoundaryParser()
    assert d.feed(stream[:pause_cut]) == [], "停在结尾 CR 后不应成熟"
    blob = d.snapshot()
    assert len(blob) <= STATE_LIMIT
    restored = MimeBoundaryParser.restore(blob)
    event = restored.feed(stream[pause_cut:])
    assert event == [[3, len(body), zlib.crc32(body) & 0xFFFFFFFF]], event


@case
def test_near_boundary_decoys_are_body() -> None:
    """与边界只差一个字符的整行（各种坏后继字节）必须全部按正文计入。"""

    decoy_suffixes = [
        b"x", b"X", b"z", b"0", b"\n", b"\rX", b"\rx",
        b"-x", b"--x", b" ", b"\t", b"\x00", b"\x7f", b"\xe8",
        b"\r",  # 仅到 CR：下一字节不是 LF 的情形在下面单独构造
    ]
    for n, bad in enumerate(decoy_suffixes):
        body = b"prefix-binary-\x00\xff" + b"\r\n--MIX" + bad + b"decoy-tail-" + str(n).encode()
        # 对 b"\r" 后缀，再补一个非 LF 字节，形成 \r<非LF> 的失败候选。
        if bad == b"\r":
            body += b"Q"
        stream = b"--MIX\r\n" + f"ID: {n % 9}\r\n\r\n".encode() + body + BOUNDARY_ORDINARY
        expected = [[n % 9, len(body), zlib.crc32(body) & 0xFFFFFFFF]]
        assert MimeBoundaryParser().feed(stream) == expected, f"decoy bad={bad!r} 整块"
        p = MimeBoundaryParser()
        got: list = []
        for b in stream:
            got.extend(p.feed(bytes([b])))
        assert got == expected, f"decoy bad={bad!r} 逐字节"

    # 题目 fixture 的原样陷阱：近似行内含 UTF-8 与一个真实裸 LF。
    decoy_body = (
        b"\x7b\x61\x4e\x42\x8a\x18\x6f\x4a\x4c\x11\x6d\xaf\xe8"
        + b"\r\n--MIXx"
        + "蓝\n光".encode("utf-8")
        + b"3042"
    )
    stream = b"--MIX\r\nID: 0\r\n\r\n" + decoy_body + BOUNDARY_ORDINARY
    assert MimeBoundaryParser().feed(stream) == [
        [0, len(decoy_body), zlib.crc32(decoy_body) & 0xFFFFFFFF]
    ]

    # 同一正文里连续多条近似行 + 一条真边界，且随机切分。
    body = (b"\r\n--MIXxone" + b"\r\n--MIXZtwo" + b"\r\n--MIX-xt three"
            + b"\r\n--MIX\rno-lf-after-cr" + b"\x00\x01\x02")
    stream = b"--MIX\r\nID: 5\r\n\r\n" + body + BOUNDARY_CLOSING
    want = [[5, len(body), zlib.crc32(body) & 0xFFFFFFFF]]
    rng = random.Random(31337)
    for chunks in make_chunks(stream, rng, 40):
        assert feed_chunks(chunks) == want


@case
def test_large_body_bounded_state() -> None:
    """20 万字节正文（含近似行）下摘要正确，且任意停顿快照仍 <=512。"""

    rng = random.Random(20261211)
    big = bytearray(rng.randbytes(200_000))
    big += b"\r\n--MIXx" + b"decoy-\xff\xfe" * 100
    big += bytes(rng.randbytes(5_000))
    big += b"\r\n--MIXx-second-decoy"
    big = bytes(big)
    stream = b"--MIX\r\nID: 9\r\n\r\n" + big + BOUNDARY_CLOSING
    want = [[9, len(big), zlib.crc32(big) & 0xFFFFFFFF]]

    rng2 = random.Random(5)
    for chunks in make_chunks(stream, rng2, 8):
        assert feed_chunks(chunks) == want, "大正文随机分块摘要不符"

    # 停在大正文中部：状态只含增量 CRC/长度 + 10 字节后缀。
    mid_cut = len(PREAMBLE_LINE) + len(b"ID: 9\r\n\r\n") + 123_456
    p = MimeBoundaryParser()
    assert p.feed(stream[:mid_cut]) == []
    blob = p.snapshot()
    assert len(blob) <= STATE_LIMIT, f"大正文中部快照 {len(blob)}>512"
    # 已到达的 123456 个正文字节 = 已提交计数 + 保留的 10 字节边界后缀。
    assert p.body_bytes + len(p.held_tail) == 123_456
    assert len(p.held_tail) == 10
    REPORT["large_body_mid_state_bytes"] = len(blob)

    # 停在关闭边界半截：迁移后正确发布。
    close_start = len(stream) - len(BOUNDARY_CLOSING)
    cut = close_start + 6
    d = MimeBoundaryParser()
    assert d.feed(stream[:cut]) == []
    blob2 = d.snapshot()
    assert len(blob2) <= STATE_LIMIT
    d2 = MimeBoundaryParser.restore(blob2)
    assert d2.feed(stream[cut:]) == want

    # 4096 字节小正文逐字节扫描，记录最坏快照读数。
    small = bytes(rng.randbytes(4096)) + b"\r\n--MIXx" + b"x" * 20
    s2 = b"--MIX\r\nID: 1\r\n\r\n" + small + BOUNDARY_ORDINARY
    q = MimeBoundaryParser()
    worst = 0
    for b in s2:
        q.feed(bytes([b]))
        worst = max(worst, len(q.snapshot()))
    assert worst <= STATE_LIMIT
    REPORT["byte_scan_worst_state_4k"] = worst


@case
def test_state_blob_validation() -> None:
    """恢复资料必须自描述、带校验；畸形 blob 明确报错而非静默错状态。"""

    data = wire_of(fixture(SEED))
    d = MimeBoundaryParser()
    d.feed(data[: len(data) // 2])
    blob = d.snapshot()

    # 合法往返。
    r = MimeBoundaryParser.restore(blob)
    assert r.snapshot() == blob
    assert r.phase == d.phase and r.body_bytes == d.body_bytes
    assert r.body_crc32 == d.body_crc32 and r.held_tail == d.held_tail

    bad_blobs = [
        b"",
        MAGIC,
        MAGIC + bytes([VERSION]),
        blob[:-1],                 # 截断校验尾
        blob + b"\x00",            # 追加字节
        blob[:-4] + b"\x00\x00\x00\x00",  # 破坏 CRC
        b"XXXX" + blob[4:],        # 错误 magic（CRC 也会随之失配）
        blob[:4] + bytes([VERSION + 1]) + blob[5:],  # 未知版本（CRC 失配先触发亦可）
    ]
    for bad in bad_blobs:
        try:
            MimeBoundaryParser.restore(bad)
        except (StateError, ValueError):
            continue
        raise AssertionError(f"畸形恢复资料应抛 StateError/ValueError: {bad[:16]!r}")

    # 整流完成后的快照只含 done 小状态，恢复后喂空不重发。
    done = MimeBoundaryParser()
    assert done.feed(data) == expected_of(fixture(SEED))
    bdone = done.snapshot()
    assert len(bdone) <= STATE_LIMIT
    rdone = MimeBoundaryParser.restore(bdone)
    assert rdone.phase == "done"
    assert rdone.feed(b"") == []


@case
def test_malformed_stream_and_failed_state() -> None:
    """非法前导/超长头行明确抛 ProtocolError 并进入不可用态。"""

    p = MimeBoundaryParser()
    try:
        p.feed(b"this is not the --MIX preamble at all\r\n")
    except ProtocolError:
        pass
    else:
        raise AssertionError("非法前导应抛 ProtocolError")
    assert p.broken
    for call in (lambda: p.feed(b"--MIX\r\n"), lambda: p.snapshot()):
        try:
            call()
        except RuntimeError:
            pass
        else:
            raise AssertionError("失败态实例不应继续接受输入/快照")

    p2 = MimeBoundaryParser()
    try:
        p2.feed(b"--MIXY" + b"\r\n")  # 前 7 字节不是合法前导行
    except ProtocolError:
        pass
    else:
        raise AssertionError("错误前导前缀应抛 ProtocolError")
    assert p2.broken

    # 超长单行头：防御性上限，避免状态无界。
    p3 = MimeBoundaryParser()
    try:
        p3.feed(b"--MIX\r\nID: " + b"A" * 400 + b"\r\n\r\n")
    except ProtocolError:
        pass
    else:
        raise AssertionError("超长头行应抛 ProtocolError")
    assert p3.broken

    # 出错不影响全新实例处理合法流。
    assert MimeBoundaryParser().feed(wire_of(fixture(SEED))) == expected_of(fixture(SEED))


@case
def test_public_api_types() -> None:
    """模块级 API 与 bytes-like 入参类型约定。"""

    data = wire_of(fixture(SEED))
    want = expected_of(fixture(SEED))

    assert parse_stream(data) == want
    assert list(iter_events([data[:100], data[100:]])) == want

    p = MimeBoundaryParser()
    assert p.feed(bytearray(data[:50])) == []
    assert p.feed(memoryview(data[50:])) == want

    q = MimeBoundaryParser()
    for bad in ("--MIX\r\n", 12345, None):
        try:
            q.feed(bad)  # type: ignore[arg-type]
        except TypeError:
            pass
        else:
            raise AssertionError(f"str/非 bytes-like 入参应抛 TypeError: {type(bad)!r}")


# ----------------------------------------------------------------------- 驱动

def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="AI-028 MIME 边界流式解析本地对照测试")
    ap.add_argument("-k", "--filter", default=None, help="只运行用例名含该子串的用例")
    ap.add_argument("-v", "--verbose", action="store_true", help="逐用例打印耗时")
    args = ap.parse_args(argv)

    print("=" * 72)
    print("AI-028 本地测试：MIME 近似边界 / 任意分块 / 512B 恢复状态")
    print(f"解释器: {sys.executable}")
    print(f"Python: {platform.python_version()} ({platform.python_implementation()})")
    print(f"平台: {platform.platform()}")
    print(f"工作目录: {os.getcwd()}")
    print(f"题目录: {HERE}")
    print(f"公开样例: 流首 {len(SAMPLE_HEAD)} 字节；首事件 {FIRST_EVENT}；总事件 {TOTAL_EVENTS}")
    print("=" * 72)

    started = time.perf_counter()
    passed: list = []
    failed: list = []
    skipped: list = []

    for fn in CASES:
        name = fn.__name__
        if args.filter and args.filter not in name:
            skipped.append(name)
            continue
        t0 = time.perf_counter()
        try:
            fn()
        except Exception:  # 记录后继续跑其余用例
            failed.append(name)
            print(f"FAIL  {name}")
            traceback.print_exc(limit=5)
        else:
            passed.append(name)
            dt = time.perf_counter() - t0
            print(f"ok    {name}" + (f"  ({dt:.3f}s)" if args.verbose else ""))

    elapsed = time.perf_counter() - started

    # 资源读数（信息性；硬性断言在各用例内）。
    try:
        rss_kb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    except Exception:  # pragma: no cover
        rss_kb = None

    print("-" * 72)
    print("资源与覆盖读数:")
    for key, value in REPORT.items():
        print(f"  {key}: {value}")
    print(f"  STATE_LIMIT: {STATE_LIMIT} 字节；blob magic={MAGIC!r} version={VERSION}")
    if rss_kb is not None:
        unit = "KB(linux)" if sys.platform.startswith("linux") else "raw ru_maxrss(macOS 为字节)"
        print(f"  ru_maxrss: {rss_kb} {unit}")
    print(f"  用例耗时: {elapsed:.2f}s")
    print("-" * 72)
    print(f"通过 {len(passed)} / 共 {len(passed) + len(failed)}"
          + (f"，跳过 {len(skipped)}: {','.join(skipped)}" if skipped else ""))
    if failed:
        print("失败用例: " + ", ".join(failed))
        return 1
    print("全部断言通过：公开验收条件（事件逐项一致 / 成熟即发 / 任意分块 / "
          "512B 可迁移恢复且不重发）均已覆盖。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
