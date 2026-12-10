#!/usr/bin/env python3
"""AI-026《反引号里的引文索引不该出现在模型引用列表》本地验收入口。

运行方式（题定解释器，Python 3.11 标准库）::

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py
    # 也支持隔离模式：python -I run_tests.py

本文件只依赖标准库与随题 fixture.py，覆盖 question.json 的全部公开验收条件：

1. 事件（验收条件·事件）：fixture(seed) 顺序产出 (线上字节, 新增事件列表)。
   解析器逐段喂入时，每个分段返回的事件与 fixture 标注逐项相等——事件形状
   就是 fixture ``add(raw, [key])`` 记录的 ``[key]``（JSON 即 ``["页13"]``，
   与随题样例“第一项发布事件”一致）；值、种类、次序逐项一致。逐字节、固定
   分块、随机分块、合并分段结果完全相同；事件只在成熟字节（结束双括号的
   第二个 ``]``）所在的那次 feed 出现。
2. 独立时限：输入仍开放、上游停在任意前缀（含恰停在成熟字节）时，截至已
   到达字节的全部成熟事件当次 feed 即可读；逐前缀核对欠发 0、多发 0。
   整条 fixture 流不含任何换行字节，直接验证“不等换行”。
3. 中断恢复：串联 8 个完整逻辑波次，seed=13..20 递增（与同题族校准惯例
   一致），整流连续序号 0..87；在全部 4137 个字节边界逐一迁移；单份二进制
   恢复资料实测最大远小于 256 字节；新实例仅获资料 + 余下输入，拼接结果与
   连续读入逐项一致，且新实例只发布切点之后的事件（零重发）。另含 220 次
   三组随机迁移、40 组多跳链式迁移、子进程级 ``--restore-hex`` 恢复。
4. 随题样例：流首 48 字节十六进制 == fixture(13) 流前缀；首事件 ``["页13"]``；
   总事件数 11；48 字节前缀末尾的开反引号使状态停在“代码区内”，恢复/续读
   仍正确。
5. 语法边界与模糊：代码区抑制、反斜杠保护、转义反引号、未闭合代码区、
   相邻引用、跨 UTF-8 字节边界的中文键、重叠前缀、随机字节 fuzz 与独立
   整段 oracle 三方对照。
6. 资源读数：解释器/平台、耗时、tracemalloc 峰值、rusage 峰值 RSS、
   各迁移战役实测最大状态字节数；结果写入 test-result.json。

任何断言失败都会以非零退出码结束。
"""

from __future__ import annotations

import importlib.util
import json
import platform
import random
import resource
import subprocess
import sys
import time
import tracemalloc
from pathlib import Path
from typing import Any, Callable

# 让中文输出在任何 stdout 编码下都不会炸（验证捕获可能使用非 UTF-8 locale）。
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
except Exception:
    pass

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))  # -I 隔离模式下也能导入同目录模块

# 以显式路径加载随题生成器 fixture.py（保留原始材料，不修改、不依赖 cwd）。
_spec = importlib.util.spec_from_file_location("fixture_ai026", HERE / "fixture.py")
assert _spec is not None and _spec.loader is not None
fixture = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fixture)

from citation_index import (  # noqa: E402
    STATE_LIMIT,
    CitationParser,
    extract_events,
    extract_keys,
)

WAVE_SEEDS = list(range(13, 13 + 8))  # 13..20：八个递增 seed 的完整波次
STATE_LIMIT_BYTES = STATE_LIMIT  # 与 citation_index.STATE_LIMIT 同一公开约定

PASS_COUNT = 0
FAILURES: list[tuple[str, str]] = []
GROUP_STATS: dict[str, dict[str, int]] = {}
REPORT: dict[str, Any] = {
    "problem": "AI-026",
    "wave_seeds": WAVE_SEEDS,
    "max_state_bytes_observed": 0,
    "state_limit_bytes": STATE_LIMIT_BYTES,
    "campaigns": {},
}


def check(name: str, cond: bool, detail: str = "") -> bool:
    """登记一条断言；失败只记录并继续，最后统一以退出码反映。"""
    global PASS_COUNT
    if cond:
        PASS_COUNT += 1
        print(f"PASS  {name}")
        return True
    FAILURES.append((name, detail))
    print(f"FAIL  {name}  {detail}")
    return False


def group(name: str) -> None:
    print("\n" + "=" * 72)
    print(f"[{name}]")
    print("=" * 72)
    GROUP_STATS.setdefault(name, {"checks": 0})


def note_state_size(n: int, campaign: str = "exhaustive") -> None:
    REPORT["max_state_bytes_observed"] = max(
        REPORT["max_state_bytes_observed"], n)
    c = REPORT["campaigns"].setdefault(campaign, {"migrations": 0, "max_state": 0})
    c["max_state"] = max(c["max_state"], n)


# --------------------------------------------------------------------------- #
# 公共工具：把 fixture 展开为完整字节流 + 整流事件 + 每个事件的成熟字节位置
# --------------------------------------------------------------------------- #
def flatten(seed: int) -> tuple[bytes, list[list[str]], list[tuple[list[str], int]]]:
    data = b""
    events: list[list[str]] = []
    mature_at: list[tuple[list[str], int]] = []
    offset = 0
    for raw, evs in fixture.fixture(seed):
        data += raw
        # fixture 的事件形状即 add(raw, [key]) 记录的 ['key']，逐元素拷贝。
        for ev in evs:
            event = list(ev)
            events.append(event)
            # 本题生成器中带事件的分段都以结束 ]] 的末字节收尾。
            mature_at.append((event, offset + len(raw) - 1))
        offset += len(raw)
    return data, events, mature_at


def oracle_events(data: bytes) -> list[list[str]]:
    """独立的整段扫描 oracle（与增量状态机不同的代码路径，同一份语法约定）。

    逐位置寻找 ``[[ref:``，再用 ``find(b']]')`` 取第一个结束序列；
    代码区/转义规则与 CitationParser 保持一致。
    """
    prefix = b"[[ref:"
    out: list[list[str]] = []
    i, n = 0, len(data)
    in_code = False
    escape = False
    while i < n:
        b = data[i]
        if in_code:
            if b == 0x60:
                in_code = False
            i += 1
            continue
        if escape:
            escape = False
            i += 1
            continue
        if b == 0x5C:
            escape = True
            i += 1
            continue
        if b == 0x60:
            in_code = True
            i += 1
            continue
        if data.startswith(prefix, i):
            key_start = i + len(prefix)
            end = data.find(b"]]", key_start)
            if end == -1:
                break  # 流结束仍无完整结束双括号：不产生事件
            key = data[key_start:end].decode("utf-8", errors="replace")
            out.append([key])
            i = end + 2
            continue
        i += 1
    return out


def random_chunk_sizes(rng: random.Random, total: int, lo: int, hi: int) -> list[int]:
    sizes: list[int] = []
    pos = 0
    while pos < total:
        size = rng.randrange(lo, hi + 1)
        sizes.append(min(size, total - pos))
        pos += sizes[-1]
    return sizes


def feed_chunks(data: bytes, sizes: list[int]) -> list[list[str]]:
    p = CitationParser()
    got: list[list[str]] = []
    pos = 0
    for size in sizes:
        got.extend(p.feed(data[pos:pos + size]))
        pos += size
    assert pos == len(data)
    return got


# --------------------------------------------------------------------------- #
# 1. 随题样例（question.json 公开约定）
# --------------------------------------------------------------------------- #
def test_public_sample() -> None:
    group("1 随题样例 question.json")
    qpath = HERE / "question.json"
    q = json.loads(qpath.read_text(encoding="utf-8"))
    check("question.json 题号为 AI-026", q.get("题号") == "AI-026")

    sample = q["随题样例"]
    head = bytes.fromhex(sample["流首最多48字节_十六进制"])
    check("样例十六进制恰好 48 字节", len(head) == 48, f"len={len(head)}")

    data13, exp13, mat13 = flatten(13)
    check("样例流首 48 字节 == fixture(13) 整流前缀", data13[:48] == head)
    check(
        "第一项发布事件 == 样例 [\"页13\"]",
        exp13[0] == sample["第一项发布事件"] == ["页13"],
        f"exp13[0]={exp13[0]!r}",
    )
    check("seed=13 总事件数 == 样例 11", len(exp13) == sample["总事件数"] == 11,
          f"n={len(exp13)}")
    check("11 个键依次为 页13..页23",
          [e[0] for e in exp13] == [f"页{13 + i}" for i in range(11)])

    p = CitationParser()
    head_events = p.feed(head)
    check("48 字节样例前缀当次只发布 [\"页13\"]", head_events == [["页13"]],
          f"got={head_events!r}")
    sd = p.state_dict()
    check("前缀末尾的开反引号使状态停在代码区内（跨块状态可感知）",
          sd["in_code"] is True and sd["escape_pending"] is False,
          json.dumps(sd, ensure_ascii=False))
    note_state_size(len(p.export_state()), "sample-head")

    rest_events = p.feed(data13[48:])
    check("携带代码区状态续读余下字节后整波 11 事件完整",
          p.events == exp13 and len(rest_events) == 10,
          f"n={len(p.events)} rest={rest_events[:2]}")
    check("一次性 extract_events(fixture13) 与标注一致",
          extract_events(data13) == exp13)
    check("extract_keys 裸键接口给出 页13..页23",
          extract_keys(data13) == [f"页{13 + i}" for i in range(11)])


# --------------------------------------------------------------------------- #
# 2. 验收条件·事件：fixture 逐段（事件形状/值/次序逐项一致）+ 额外 seed
# --------------------------------------------------------------------------- #
def test_fixture_segment_contract() -> None:
    group("2 fixture 逐段事件契约（事件种类/值/次序逐项一致）")
    for seed in WAVE_SEEDS + [0, 1, 42, 2026]:
        p = CitationParser()
        accumulated: list[list[str]] = []
        segment_ok = True
        detail = ""
        for raw, evs in fixture.fixture(seed):
            produced = p.feed(raw)
            if produced != evs:  # 直接比较 fixture 标注的事件对象（同为 [key] 形状）
                segment_ok = False
                detail = f"raw={raw.hex()} expected={evs!r} produced={produced!r}"
                break
            accumulated.extend(produced)
        expected = [list(e) for _, evs in fixture.fixture(seed) for e in evs]
        check(f"seed={seed} 每个分段的新增事件与 fixture 标注逐项相等",
              segment_ok and accumulated == expected and len(accumulated) == 11,
              detail)
        check(f"seed={seed} 事件均为单元素字符串列表 [key]",
              all(isinstance(e, list) and len(e) == 1 and isinstance(e[0], str)
                  for e in accumulated))


# --------------------------------------------------------------------------- #
# 3. 独立时限 + 成熟字节位置：逐字节即时送达，任意前缀停顿零欠/零多
# --------------------------------------------------------------------------- #
def test_immediacy_and_open_pause() -> None:
    group("3 独立时限：成熟字节当次送达，开放流任意停顿欠0多0")
    data, exp, mat = flatten(13)
    check("fixture(13) 整条流不含换行字节（需求要求不等换行）", b"\n" not in data)

    # 3.1 逐字节喂入：记录每个事件实际出现的字节下标，必须恰为成熟位置。
    p = CitationParser()
    emission_positions: list[int] = []
    emission_events: list[list[str]] = []
    per_byte_return_ok = True
    for i, b in enumerate(data):
        new = p.feed(bytes([b]))
        for ev in new:
            emission_positions.append(i)
            emission_events.append(ev)
        # 当次 feed 的返回只能包含恰好在字节 i 成熟的事件。
        mature_at_i = [ev for ev, pos in mat if pos == i]
        if new != mature_at_i:
            per_byte_return_ok = False
            break
    check("逐字节喂入：每个事件在闭合 ]] 的第二个括号字节当次返回",
          per_byte_return_ok and emission_events == exp
          and emission_positions == [mpos for _, mpos in mat],
          f"positions={emission_positions} expected={[mpos for _, mpos in mat]}")
    check("逐字节累计事件与 fixture 整流一致（11 项、次序一致）",
          p.events == exp and len(p.keys) == 11)

    # 3.2 上游在任意前缀 n 处停顿：一次性喂入 data[:n] 后必须恰好读到
    #     所有成熟位置 < n 的事件，不多不少。
    prefix_failures: list[str] = []
    for n in range(len(data) + 1):
        q = CitationParser()
        got = q.feed(data[:n])
        want = [ev for ev, pos in mat if pos < n]
        if got != want or q.events != want:
            prefix_failures.append(f"n={n} got={got!r} want={want!r}")
            if len(prefix_failures) >= 3:
                break
    check(f"全部 {len(data) + 1} 个前缀停顿点：成熟事件全可读且零多发",
          not prefix_failures, "; ".join(prefix_failures))

    # 3.3 恰停在每个成熟字节（n=pos+1）：事件必须已经可读（对照“固定块读取
    #     停在块边界会欠 1 项”的失败模式，本解析器按字节即时发布）。
    mature_pause_ok = True
    for ev, pos in mat:
        q = CitationParser()
        got = q.feed(data[:pos + 1])
        if got[-1:] != [ev] or len(got) != mat.index((ev, pos)) + 1:
            mature_pause_ok = False
            break
    check("11 个成熟字节上立即停顿：对应事件均已送达且累计序号正确",
          mature_pause_ok)
    q = CitationParser()
    first = q.feed(data[:47])  # 首个引用在字节 46 成熟，前缀长度 47
    check("首个成熟点 data[:47] 当次即得 [\"页13\"]（其后无换行）",
          first == [["页13"]], f"first={first!r}")

    # 3.4 以 fixture 的 22 个生成分段作为“上游逐段到达、段间停顿”的驱动。
    sink: list[list[str]] = []
    driver = CitationParser()
    seg_cumulative: list[list[str]] = []
    seg_ok = True
    for raw, evs in fixture.fixture(13):
        sink.extend(driver.feed(raw))
        seg_cumulative.extend(list(e) for e in evs)
        if sink != seg_cumulative:
            seg_ok = False
            break
    check("分段到达 + 段间停顿驱动：每个停顿点下游已收事件 == 该段标注累计",
          seg_ok and sink == exp)


# --------------------------------------------------------------------------- #
# 4. 任意分块等价性：固定尺寸 / 随机切分 / 逐字节 / 合并 / 全切点两段
# --------------------------------------------------------------------------- #
def test_chunk_invariance(stream8: bytes, exp8: list[list[str]]) -> None:
    group("4 任意分块等价性")
    data13, exp13, _ = flatten(13)

    fixed_sizes = [1, 2, 3, 4, 5, 6, 7, 8, 13, 16, 31, 47, 48, 64, 128,
                   256, 517, 4096]
    # 每种固定块长都用该步长切完整条流（random.Random(s) 令 lo=hi=s）。
    fixed_results = []
    for s in fixed_sizes:
        fixed_results.append(feed_chunks(data13, random_chunk_sizes(
            random.Random(s), len(data13), s, s)))
    check("18 种固定块长（1..4096，含 47/48 临界）结果均一致",
          all(r == exp13 for r in fixed_results))

    rng = random.Random(20261211)
    trials13_ok = True
    for _ in range(100):
        sizes = random_chunk_sizes(rng, len(data13), 1, 97)
        if feed_chunks(data13, sizes) != exp13:
            trials13_ok = False
            break
    check("seed=13 的 100 组随机分块（块长 1..97）结果一致", trials13_ok)

    trials8_ok = True
    for _ in range(40):
        sizes = random_chunk_sizes(rng, len(stream8), 1, 500)
        if feed_chunks(stream8, sizes) != exp8:
            trials8_ok = False
            break
    check("8 波整流流的 40 组随机分块结果一致（88 事件）", trials8_ok)

    bytewise = feed_chunks(data13, [1] * len(data13))
    check("逐字节喂入结果一致", bytewise == exp13)
    check("整块一次喂入结果一致", CitationParser().feed(data13) == exp13)

    # 任意切点切成两段（不迁移状态、仅两次 feed），518 个切点全覆盖。
    two_half_ok = True
    for k in range(len(data13) + 1):
        p = CitationParser()
        if p.feed(data13[:k]) + p.feed(data13[k:]) != exp13:
            two_half_ok = False
            break
    check(f"seed=13 全部 {len(data13) + 1} 个切点的两段喂入等价", two_half_ok)

    # 合并分段：每 3 个 fixture 段合并为一次 feed。
    parts = fixture.fixture(13)
    merged = CitationParser()
    merged_events: list[list[str]] = []
    for i in range(0, len(parts), 3):
        blob = b"".join(raw for raw, _ in parts[i:i + 3])
        merged_events.extend(merged.feed(blob))
    check("每 3 个生成分段合并喂入结果一致", merged_events == exp13)


# --------------------------------------------------------------------------- #
# 5. 中断恢复：8 波、任意字节边界迁移、<=256B、零重发（核心验收）
# --------------------------------------------------------------------------- #
NAMED_CUTS = {
    18: "反斜杠刚处理完（esc 挂起）",
    19: "被保护的首个 [ 已消费",
    35: "段A末尾孤立 [ 已匹配前缀第 1 字节",
    36: "段B首 [ 补齐 [[",
    40: "前缀 [[ref: 完整匹配、键刚开始",
    41: "键停在 页 的首字节 0xE9（半个 UTF-8）",
    42: "键累积 e9 a1",
    43: "键累积完整 页(e9 a1 b5)",
    45: "键为 页13、尚未见闭合括号",
    46: "键为 页13 + 第一个 ]",
    47: "]] 齐全、页13 已发布并复位",
    48: "下一波开反引号已使状态进入代码区",
}


def test_recovery_exhaustive(stream8: bytes, exp8: list[list[str]]) -> dict:
    group("5 中断恢复：8 波 × 全字节边界迁移 + 256B 状态")
    wave_ends = []
    acc = 0
    for s in WAVE_SEEDS:
        _, evs, _ = flatten(s)
        acc += len(evs)
        wave_ends.append(acc)
    check("8 波共 88 事件，波边界累计序号 [11,22,...,88]（整流连续）",
          len(exp8) == 88 and wave_ends == [11 * (w + 1) for w in range(8)],
          f"wave_ends={wave_ends}")
    check("整流序号抽查：#0=页13 #10=页23 #11=页14 #87=页30",
          exp8[0] == ["页13"] and exp8[10] == ["页23"]
          and exp8[11] == ["页14"] and exp8[87] == ["页30"],
          f"{exp8[0]} {exp8[10]} {exp8[11]} {exp8[87]}")

    # 连续参考实现。
    ref = CitationParser()
    ref_events = ref.feed(stream8)
    check("单实例连续读入 8 波 == 整流期望", ref_events == exp8)

    L = len(stream8)
    p1 = CitationParser()          # 随切点推进的“旧实例”
    published: list[list[str]] = []
    max_blob = 0
    max_blob_cut = -1
    roundtrip_bad: list[int] = []
    mismatch_cuts: list[int] = []
    oversized: list[tuple[int, int]] = []
    named_states: dict[int, dict[str, Any]] = {}

    for k in range(L + 1):
        blob = p1.export_state()
        note_state_size(len(blob), "exhaustive-cut")
        if len(blob) > max_blob:
            max_blob, max_blob_cut = len(blob), k
        if len(blob) > STATE_LIMIT_BYTES:
            oversized.append((k, len(blob)))
        # 序列化资料必须自洽：恢复后再次导出逐字节相同。
        try:
            restored_probe = CitationParser.restore(blob)
            if restored_probe.export_state() != blob:
                roundtrip_bad.append(k)
        except Exception as exc:  # noqa: BLE001
            roundtrip_bad.append(k)
            print(f"  restore 异常 cut={k}: {exc!r}")
        # 新实例仅获得资料 + 余下输入。
        p2 = CitationParser.restore(blob)
        tail = p2.feed(stream8[k:])
        if published + tail != exp8:
            mismatch_cuts.append(k)
        # 新实例只能发布切点之后的事件：已发布事件不得重发。
        if tail != exp8[len(published):]:
            mismatch_cuts.append(k + 100000)  # 标记为重发/错尾类失败
        if k in NAMED_CUTS:
            named_states[k] = p1.state_dict()
        # 旧实例继续吞掉第 k 个字节，供下一切点使用。
        published.extend(p1.feed(stream8[k:k + 1]))

    check(f"全部 {L + 1} 个字节边界迁移：拼接事件与连续读入逐项一致（欠0/多0）",
          not mismatch_cuts, f"bad_cuts={mismatch_cuts[:10]} count={len(mismatch_cuts)}")
    check("全部切点：恢复资料往返序列化逐字节一致、可重建",
          not roundtrip_bad, f"bad={roundtrip_bad[:10]}")
    check(f"单份恢复资料全程 <= {STATE_LIMIT_BYTES} 字节"
          f"（实测最大 {max_blob}B @cut {max_blob_cut}）",
          not oversized and max_blob <= STATE_LIMIT_BYTES,
          f"oversized={oversized[:5]}")
    REPORT["exhaustive_cuts"] = L + 1
    REPORT["max_state_cut"] = max_blob_cut

    # 具名 hazard 边界的状态内容核对（题面点名的三类跨越）。
    def sd(k: int) -> dict[str, Any]:
        return named_states[k]

    check("cut=18 状态携带转义挂起（跨过反斜杠）",
          sd(18)["escape_pending"] is True and sd(18)["in_code"] is False,
          json.dumps(sd(18), ensure_ascii=False))
    check("cut=19 被保护字节消费后转义挂起清除、前缀进度归零",
          sd(19)["escape_pending"] is False and sd(19)["prefix_matched"] == 0)
    check("cut=35 孤立 [ 保留为前缀匹配进度 pm=1（半个引用标记）",
          sd(35)["mode"] == "scan" and sd(35)["prefix_matched"] == 1,
          json.dumps(sd(35), ensure_ascii=False))
    check("cut=40 前缀完整后进入键累积态（空键）",
          sd(40)["mode"] == "key" and sd(40)["key_hex"] == "")
    check("cut=41 半个中文键 0xE9 原样保存在恢复状态中",
          sd(41)["mode"] == "key" and sd(41)["key_hex"] == "e9",
          sd(41)["key_hex"])
    check("cut=43 跨块中文键 页 的三字节完整保留 e9a1b5",
          sd(43)["key_hex"] == "e9a1b5")
    check("cut=45 键缓冲为 页13（e9a1b53133），尚未误发布",
          sd(45)["key_hex"] == "e9a1b53133" and sd(45)["events_emitted"] == 0,
          json.dumps(sd(45), ensure_ascii=False))
    check("cut=46 键缓冲追加第一个 ]（e9a1b531335d），仍未闭合",
          sd(46)["key_hex"] == "e9a1b531335d" and sd(46)["events_emitted"] == 0)
    check("cut=47 结束双括号齐全后 页13 已发布、状态复位",
          sd(47)["mode"] == "scan" and sd(47)["prefix_matched"] == 0
          and sd(47)["events_emitted"] == 1,
          json.dumps(sd(47), ensure_ascii=False))
    check("cut=48 开反引号后状态为代码区内（跨过开反引号迁移点）",
          sd(48)["in_code"] is True, json.dumps(sd(48), ensure_ascii=False))

    print("\n  题面点名的关键迁移点状态读数：")
    for k, desc in NAMED_CUTS.items():
        s = named_states[k]
        print(f"    cut={k:4d} ({desc})  mode={s['mode']:<4} "
              f"code={int(s['in_code'])} esc={int(s['escape_pending'])} "
              f"pm={s['prefix_matched']} key_hex={s['key_hex'] or '-'}")
    return named_states


def test_recovery_campaigns_and_cli(stream8: bytes, exp8: list[list[str]]) -> None:
    group("6 随机迁移战役 / 多跳链式迁移 / 子进程恢复")
    L = len(stream8)

    # 6.1 三组独立切分点、共 220 次恢复（对齐出题校准的 220 次规模，更强：
    #     前缀与余下输入都随机分块）。
    total_trials = 0
    all_ok = True
    first_bad = ""
    for group_id, (seed, count) in enumerate(((101, 73), (202, 73), (303, 74)), 1):
        rng = random.Random(seed)
        for _ in range(count):
            total_trials += 1
            cut = rng.randrange(0, L + 1)
            a = CitationParser()
            before: list[list[str]] = []
            pos = 0
            while pos < cut:  # 前缀随机分块到达
                size = rng.randrange(1, max(2, cut - pos + 1))
                before.extend(a.feed(stream8[pos:pos + size]))
                pos += size
            blob = a.export_state()
            note_state_size(len(blob), f"campaign-group{group_id}")
            if len(blob) > STATE_LIMIT_BYTES:
                all_ok = False
                first_bad = f"oversized cut={cut} size={len(blob)}"
                break
            b = CitationParser.restore(blob)
            after: list[list[str]] = []
            pos = cut
            sizes = random_chunk_sizes(rng, L - cut, 1, 120) if L > cut else []
            for size in sizes:
                after.extend(b.feed(stream8[pos:pos + size]))
                pos += size
            if before + after != exp8 or after != exp8[len(before):]:
                all_ok = False
                first_bad = f"group{group_id} cut={cut} nbefore={len(before)}"
                break
        if not all_ok:
            break
    REPORT["campaigns"]["three-groups-220"] = {"migrations": total_trials}
    check(f"三组独立切分点共 {total_trials} 次随机迁移全部一致且零重发",
          total_trials == 220 and all_ok, first_bad)

    # 6.2 多跳链式迁移：一条流切成 6..14 段，每段边界都迁移到新实例。
    rng = random.Random(555)
    chain_ok = True
    chain_trials = 0
    chain_max = 0
    for _ in range(40):
        chain_trials += 1
        cuts = sorted(rng.sample(range(1, L), rng.randrange(6, 15)))
        hops = [0] + cuts + [L]
        parser = CitationParser()
        collected: list[list[str]] = []
        for a, b in zip(hops, hops[1:]):
            blob = parser.export_state()
            chain_max = max(chain_max, len(blob))
            note_state_size(len(blob), "multi-hop")
            parser = CitationParser.restore(blob)
            collected.extend(parser.feed(stream8[a:b]))
        if collected != exp8:
            chain_ok = False
            break
    check(f"40 组多跳链式迁移（每组 6..14 跳）结果完全一致",
          chain_ok and chain_max <= STATE_LIMIT_BYTES, f"max={chain_max}")

    # 6.3 子进程级恢复：新进程仅收到 --restore-hex 资料与 stdin 余下输入，
    #     与题面“新实例仅获该资料和余下输入”的部署形态一致。
    cli_path = HERE / "citation_index.py"
    # 全流 CLI：JSONL 事件行 == 期望。
    proc = subprocess.run(
        [sys.executable, str(cli_path)], input=stream8,
        capture_output=True, timeout=60,
    )
    check("CLI 全流解析退出码 0 且 stderr 为空",
          proc.returncode == 0 and not proc.stderr,
          proc.stderr.decode("utf-8", "replace")[:300])
    cli_events = [json.loads(line) for line in proc.stdout.splitlines() if line]
    check("CLI JSONL 88 个事件与 fixture 整流逐项一致（每行 [key]）",
          cli_events == exp8, f"n={len(cli_events)} first={cli_events[:2]}")

    cli_restore_ok = True
    cli_detail = ""
    for cut in (18, 41, 48, 517, 1500, 3000, L):
        ref_p = CitationParser()
        before = ref_p.feed(stream8[:cut])
        blob = ref_p.export_state()
        proc = subprocess.run(
            [sys.executable, str(cli_path), "--restore-hex", blob.hex()],
            input=stream8[cut:], capture_output=True, timeout=60,
        )
        if proc.returncode != 0:
            cli_restore_ok = False
            cli_detail = f"cut={cut} rc={proc.returncode} {proc.stderr[:200]!r}"
            break
        tail = [json.loads(line) for line in proc.stdout.splitlines() if line]
        if before + tail != exp8 or tail != exp8[len(before):]:
            cli_restore_ok = False
            cli_detail = f"cut={cut} before={len(before)} tail={len(tail)}"
            break
    check("7 个代表性切点的子进程 --restore-hex 恢复零欠/零重发",
          cli_restore_ok, cli_detail)

    # 损坏资料必须明确报错而非静默产出。
    bad = subprocess.run(
        [sys.executable, str(cli_path), "--restore-hex", "deadbeef"],
        input=b"", capture_output=True, timeout=30,
    )
    check("CLI 收到损坏恢复资料以非零码退出", bad.returncode != 0)


# --------------------------------------------------------------------------- #
# 7. 语法边界探针（题面三类文本 + 相邻/UTF-8/重叠等）
# --------------------------------------------------------------------------- #
def test_synthetic_grammar() -> None:
    group("7 合成语法边界探针")
    cases: list[tuple[str, bytes, list[list[str]]]] = [
        ("行内代码内的引用被抑制",
         b"before `[[ref:hidden]]` after [[ref:ok]]", [["ok"]]),
        ("单个反斜杠保护的伪引用不产生事件",
         b"\\[[ref:literal]]", []),
        ("两个反斜杠=转义反斜杠后，引用仍有效",
         b"\\\\[[ref:real]]", [["real"]]),
        ("被转义的反引号不开代码区，其后引用有效",
         b"\\`[[ref:k1]]", [["k1"]]),
        ("开反引号未闭合时其后所有引用都在代码区内",
         b"`[[ref:a]] text [[ref:b]]", []),
        ("两个引用紧邻无分隔、立即各发一次",
         b"[[ref:a]][[ref:b]]", [["a"], ["b"]]),
        ("引用后普通文本不影响事件",
         b"[[ref:k]]tail", [["k"]]),
        ("换行不影响识别（本任务不以行为边界）",
         "x\n[[ref:行]]\ny".encode("utf-8"), [["行"]]),
        ("代码区内反斜杠是字面量，闭合后引用有效",
         b"`\\[[ref:x]]` [[ref:y]]", [["y"]]),
        ("三重左括号的重叠前缀从第二个 [ 起成立",
         b"[[[ref:over]]", [["over"]]),
        ("缺少结束双括号的未完成引用不发布",
         b"[[ref:partial", []),
        ("只有前缀没有键与结束符不发布",
         b"[[ref:", []),
        ("代码区开合多次，仅区外引用入索引",
         b"`c1`[[ref:x]]`c2`[[ref:y]]", [["x"], ["y"]]),
        ("中文键与数字混合、含 emoji 无关字节",
         "[[ref:页13🌿]]".encode("utf-8"), [["页13🌿"]]),
    ]
    all_ok = True
    detail = ""
    for name, data, want in cases:
        one = extract_events(data)
        bytewise = feed_chunks(data, [1] * len(data)) if data else []
        rng = random.Random(hash(name) & 0xFFFF)
        rand = feed_chunks(data, random_chunk_sizes(rng, len(data), 1, 5)) if data else []
        oracle = oracle_events(data)
        ok = one == want == bytewise == rand == oracle
        check(f"语法用例：{name}", ok,
              f"want={want!r} one={one!r} byte={bytewise!r} rand={rand!r} oracle={oracle!r}")
        all_ok = all_ok and ok
    # 中文键在每一个 UTF-8/标记字节边界切开都必须还原。
    key_stream = "[[ref:中文键]]".encode("utf-8")
    split_ok = True
    for cut in range(1, len(key_stream)):
        p = CitationParser()
        got = p.feed(key_stream[:cut]) + p.feed(key_stream[cut:])
        if got != [["中文键"]]:
            split_ok = False
            break
    check(f"中文键流在全部 {len(key_stream) - 1} 个字节边界切分均还原为 中文键",
          split_ok)
    # 迁移停在该键的每个字节上也成立（状态携带半个键）。
    mig_ok = True
    for cut in range(len(key_stream) + 1):
        a = CitationParser()
        before = a.feed(key_stream[:cut])
        b = CitationParser.restore(a.export_state())
        if before + b.feed(key_stream[cut:]) != [["中文键"]]:
            mig_ok = False
            break
    check("中文键流全部字节边界迁移后结果不变", mig_ok)
    check("合成语法用例总体通过", all_ok)


# --------------------------------------------------------------------------- #
# 8. 随机字节 fuzz：增量状态机 vs 独立 oracle（含迁移），保证任意 bytes 不崩
# --------------------------------------------------------------------------- #
def test_fuzz() -> None:
    group("8 随机字节 fuzz 与 oracle 对照")
    rng = random.Random(987654321)
    tokens = [b"[", b"]", b"[[", b"]]", b"[[ref:", b"ref:", b"\\", b"`",
              "页".encode(), "中文".encode(), "键".encode(), b"a", b"0",
              b" ", b"\n", "🌿".encode(), b"<&", b'"',
              bytes([0xE9, 0xA1, 0xB5])]  # 半个/整个 UTF-8 片段
    fuzz_ok = True
    first_detail = ""
    n_cases = 400
    for trial in range(n_cases):
        parts = []
        for _ in range(rng.randrange(0, 40)):
            if rng.random() < 0.75:
                parts.append(rng.choice(tokens))
            else:
                parts.append(bytes([rng.randrange(256)]))
        data = b"".join(parts)
        want = oracle_events(data)
        one = extract_events(data)
        bytewise = feed_chunks(data, [1] * len(data)) if data else []
        sizes = random_chunk_sizes(rng, len(data), 1, 17) if data else []
        rand = feed_chunks(data, sizes)
        # 随机切点迁移（checkpoint 体积随超长键增长是通用格式的正常行为；
        # 256B 硬约束在题定 fixture 负载上由第 5/6 组逐切点核对）。
        cut = rng.randrange(0, len(data) + 1)
        a = CitationParser()
        before = a.feed(data[:cut])
        blob = a.export_state()
        b = CitationParser.restore(blob)
        migrated = before + b.feed(data[cut:])
        if one != want or bytewise != want or rand != want or migrated != want:
            fuzz_ok = False
            first_detail = (f"trial={trial} data={data!r} want={want!r} "
                            f"one={one!r} byte={bytewise!r} rand={rand!r} "
                            f"migrated={migrated!r}")
            break
    check(f"{n_cases} 组随机/对抗字节：整段/逐字节/随机分块/迁移 与 oracle 全一致",
          fuzz_ok, first_detail)

    # 专门的“短流 fuzz 状态大小”：所有 fuzz 用例若键不超长，状态应 <=256。
    size_ok = True
    max_fuzz_state = 0
    rng2 = random.Random(13579)
    for _ in range(200):
        data = bytes(rng2.randrange(256) for _ in range(rng2.randrange(0, 80)))
        p = CitationParser()
        p.feed(data)
        max_fuzz_state = max(max_fuzz_state, p.state_size())
        # 80 字节输入内任何部分键都不可能让状态超过 256。
        if p.state_size() > 256:
            size_ok = False
            break
    check(f"200 组短随机流（<=80B）状态资料均 <=256B（最大 {max_fuzz_state}B）",
          size_ok and max_fuzz_state <= 256)


# --------------------------------------------------------------------------- #
# main：组织执行 + 资源读数 + JSON 报告
# --------------------------------------------------------------------------- #
def main() -> int:
    t0 = time.perf_counter()
    tracemalloc.start()

    # 预先构建八波整流流，供多个测试共享。
    stream8 = b""
    exp8: list[list[str]] = []
    for seed in WAVE_SEEDS:
        d, ev, _ = flatten(seed)
        stream8 += d
        exp8.extend(ev)
    REPORT["stream8_bytes"] = len(stream8)
    REPORT["stream8_events"] = len(exp8)

    test_public_sample()
    test_fixture_segment_contract()
    test_immediacy_and_open_pause()
    test_chunk_invariance(stream8, exp8)
    test_recovery_exhaustive(stream8, exp8)
    test_recovery_campaigns_and_cli(stream8, exp8)
    test_synthetic_grammar()
    test_fuzz()

    elapsed = time.perf_counter() - t0
    _, peak_trace = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    try:
        ru = resource.getrusage(resource.RUSAGE_SELF)
        maxrss = ru.ru_maxrss  # macOS 为字节；Linux 为 KiB
    except Exception:  # noqa: BLE001
        maxrss = -1

    REPORT.update({
        "elapsed_seconds": round(elapsed, 3),
        "python": sys.version.split()[0],
        "python_executable": sys.executable,
        "platform": platform.platform(),
        "machine": platform.machine(),
        "checks_passed": PASS_COUNT,
        "failures": [{"name": n, "detail": d} for n, d in FAILURES],
        "tracemalloc_peak_bytes": peak_trace,
        "rusage_maxrss_raw": maxrss,
        "state_limit_bytes": STATE_LIMIT_BYTES,
    })
    report_path = HERE / "test-result.json"
    try:
        report_path.write_text(
            json.dumps(REPORT, ensure_ascii=False, indent=2, sort_keys=True),
            encoding="utf-8")
    except Exception as exc:  # noqa: BLE001
        print(f"WARN  无法写入 {report_path}: {exc!r}")

    print("\n" + "#" * 72)
    print("资源与覆盖读数")
    print("#" * 72)
    print(f"解释器      : {sys.executable}  (Python {sys.version.split()[0]})")
    print(f"平台        : {platform.platform()} / {platform.machine()}")
    print(f"八波整流    : {len(stream8)} 字节 / {len(exp8)} 事件 "
          f"(seeds={WAVE_SEEDS})")
    print(f"穷尽迁移    : {REPORT.get('exhaustive_cuts')} 个字节边界 × "
          f"恢复+续读；另 220 次三组随机迁移 + 40 组多跳 + 7 个子进程恢复")
    print(f"状态资料上限: {STATE_LIMIT_BYTES} 字节；实测最大 "
          f"{REPORT['max_state_bytes_observed']} 字节 "
          f"@cut {REPORT.get('max_state_cut')}")
    print(f"耗时        : {elapsed:.3f} s；tracemalloc 峰值 {peak_trace} 字节；"
          f"rusage ru_maxrss={maxrss}")
    print(f"断言通过    : {PASS_COUNT}；失败: {len(FAILURES)}")
    print(f"JSON 报告   : {report_path}")
    if FAILURES:
        print("\n失败项：")
        for name, detail in FAILURES:
            print(f"  - {name} :: {detail}")
        print("RUN_TESTS_RESULT: FAILED")
        return 1
    print("ALL TESTS PASSED")
    print("RUN_TESTS_RESULT: OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
