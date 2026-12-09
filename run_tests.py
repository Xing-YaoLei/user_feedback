#!/opt/homebrew/bin/python3
"""CODE-009 本地测试入口：真实断言 + 独立暴力对照 + 重排/换名不变性 + 同机计时。

运行：
    /opt/homebrew/bin/python3 run_tests.py
（或在已配置 python3 的环境里 `python3 run_tests.py`。）

不依赖 pytest / NumPy，仅标准库。退出码 0 表示全部通过。
"""

from __future__ import annotations

import importlib.util
import json
import random
import subprocess
import sys
import time
from itertools import permutations
from pathlib import Path

sys.dont_write_bytecode = True  # 不向随题 sample/ 等目录写 __pycache__

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))

from code009.core import (  # noqa: E402
    STATUS_KEEP,
    STATUS_MAY,
    STATUS_RENAME,
    analyze,
    analyze_extended,
    analyze_base,
    analyze_json_text,
    pair_review,
)

SAMPLE_DIR = ROOT / "sample"
CODE_CLI = ROOT / "code009" / "cli.py"
DATA_DIR = ROOT / "code009" / "data"

PASS = 0
FAIL = 0
FAILURES: list[str] = []
PRINTED: list[str] = []


def note(msg: str = "") -> None:
    PRINTED.append(msg)
    print(msg)


def check(name: str, fn):
    global PASS, FAIL
    try:
        fn()
    except Exception as exc:  # noqa: BLE001 - 测试需要汇总所有失败
        FAIL += 1
        FAILURES.append(f"{name}: {type(exc).__name__}: {exc}")
        print(f"  ✗ {name} -- {type(exc).__name__}: {exc}")
    else:
        PASS += 1
        print(f"  ✓ {name}")


def assert_eq(actual, expected, msg=""):
    if actual != expected:
        raise AssertionError(f"{msg} expected={expected!r} actual={actual!r}")


# ---------------------------------------------------------------------------
# 材料加载（sample/ 为随题离线材料；存在时用其生成器与外部预览做对照）
# ---------------------------------------------------------------------------

def _load_sample_module(mod_name: str, filename: str):
    spec = importlib.util.spec_from_file_location(mod_name, SAMPLE_DIR / filename)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    return mod


SAMPLES = None
ROUNDS = None
ROUND_PREVIEW = None
if SAMPLE_DIR.exists():
    try:
        SAMPLES = _load_sample_module("code009_t_samples", "samples.py")
        ROUNDS = _load_sample_module("code009_t_rounds", "rounds.py")
        # round_preview 内部 `from rounds import make` / `from replay import ...`，
        # 把 sample 目录加入 path 后按原名导入以复用其外部读数。
        if str(SAMPLE_DIR) not in sys.path:
            sys.path.insert(0, str(SAMPLE_DIR))
        import round_preview as _rp  # type: ignore
        ROUND_PREVIEW = _rp
    except Exception as exc:  # noqa: BLE001
        note(f"[warn] 未能加载 sample/ 材料做对照：{exc}")


def material_payload(generator: str, kind: str, seed: int = 29):
    if generator == "samples":
        return SAMPLES.sample(9, kind, seed)
    return ROUNDS.make(9, kind, seed)


# ---------------------------------------------------------------------------
# 独立暴力预言机
# ---------------------------------------------------------------------------

def brute_pair_review(rows):
    """对全部样本对直接枚举，得到计数与字典序最小编号对（基础形态预言机）。"""
    split_pairs = set()
    merge_pairs = set()
    rec = {sid: (old, new) for sid, old, new in rows}
    sids = sorted(rec)
    for a_idx in range(len(sids)):
        for b_idx in range(a_idx + 1, len(sids)):
            u, v = sids[a_idx], sids[b_idx]
            if u > v:
                u, v = v, u
            ou, nu = rec[u]
            ov, nv = rec[v]
            if ou == ov and nu != nv:
                split_pairs.add((u, v))
            elif ou != ov and nu == nv:
                merge_pairs.add((u, v))
    return {
        "split_count": len(split_pairs),
        "merge_count": len(merge_pairs),
        "split_min": min(split_pairs) if split_pairs else None,
        "merge_min": min(merge_pairs) if merge_pairs else None,
        "interchangeable": not split_pairs and not merge_pairs,
    }


def brute_extended_oracle(k, rows, focus=None):
    """枚举 k! 个命名，给出最优值、每单元状态与 focus 见证事实（扩展预言机）。"""
    w = [[0] * k for _ in range(k)]
    for _sid, o, n in rows:
        w[o][n] += 1
    perms = list(permutations(range(k)))
    scores = [sum(w[i][p[i]] for i in range(k)) for p in perms]
    opt = max(scores)
    optimal = [list(p) for p, s in zip(perms, scores) if s == opt]
    status = {}
    for i in range(k):
        for j in range(k):
            using = [p for p in optimal if p[i] == j]
            if len(using) == len(optimal):
                status[(i, j)] = STATUS_KEEP
            elif using:
                status[(i, j)] = STATUS_MAY
            else:
                status[(i, j)] = STATUS_RENAME
    focus_facts = None
    if focus is not None:
        fo, fn = focus
        keep_opts = [p for p in optimal if p[fo] == fn]
        rename_opts = [p for p in optimal if p[fo] != fn]
        if keep_opts and rename_opts:
            fst = STATUS_MAY
        elif keep_opts:
            fst = STATUS_KEEP
        else:
            fst = STATUS_RENAME
        focus_facts = {
            "status": fst,
            "keep_witness": list(keep_opts[0]) if keep_opts else None,
            "rename_witness": list(rename_opts[0]) if rename_opts else None,
            "optimal_set_size": len(optimal),
        }
    return {"w": w, "opt": opt, "optimal": optimal, "status": status,
            "focus": focus_facts}


def rows_from_matrix(w, id_start=1, id_step=1):
    """把计数矩阵展开成带唯一样本编号的行（编号按展开顺序递增）。"""
    rows = []
    sid = id_start
    for i, row in enumerate(w):
        for j, c in enumerate(row):
            for _ in range(c):
                rows.append([sid, i, j])
                sid += id_step
    return rows


# ---------------------------------------------------------------------------
# 测试组
# ---------------------------------------------------------------------------

def test_base_golden_materials():
    note("\n[1] 随题基础小样的真实读数与手写对照")
    ordinary = material_payload("samples", "ordinary")
    contrast = material_payload("samples", "contrast")
    ro = analyze_base(ordinary)
    rc = analyze_base(contrast)
    note(f"  base ordinary -> split={ro['split_pairs']['count']} "
         f"pair={ro['split_pairs']['lex_min_pair']}；"
         f"merge={ro['merged_pairs']['count']} pair={ro['merged_pairs']['lex_min_pair']}；"
         f"interchangeable={ro['interchangeable']}")
    note(f"  base contrast -> split={rc['split_pairs']['count']} "
         f"pair={rc['split_pairs']['lex_min_pair']}；"
         f"merge={rc['merged_pairs']['count']} pair={rc['merged_pairs']['lex_min_pair']}；"
         f"interchangeable={rc['interchangeable']}")

    def t_ordinary():
        assert_eq(ro["split_pairs"]["count"], 0)
        assert_eq(ro["merged_pairs"]["count"], 0)
        assert_eq(ro["split_pairs"]["lex_min_pair"], None)
        assert_eq(ro["merged_pairs"]["lex_min_pair"], None)
        assert_eq(ro["interchangeable"], True)
        assert_eq(ro["sample_count"], 4)
    check("base ordinary：两版仅换名，0 拆开/0 并合，可互换", t_ordinary)

    def t_contrast():
        assert_eq(rc["split_pairs"]["count"], 2)
        assert_eq(rc["merged_pairs"]["count"], 2)
        assert_eq(rc["split_pairs"]["lex_min_pair"], [2, 100])
        assert_eq(rc["merged_pairs"]["lex_min_pair"], [2, 9])
        assert_eq(rc["interchangeable"], False)
        # 与暴力枚举一致
        bo = brute_pair_review(contrast)
        assert_eq((bo["split_count"], bo["merge_count"], bo["split_min"],
                   bo["merge_min"], bo["interchangeable"]),
                  (2, 2, (2, 100), (2, 9), False))
    check("base contrast：拆开对 {(2,100),(7,9)} 最小 (2,100)；"
          "并合对 {(2,9),(7,100)} 最小 (2,9)", t_contrast)

    # 外部预览 replay.partition_preview 只比较簇大小多重集，两档都为 true；
    # 本组件的可互换标志是更强的“分区等价（存在标签双射）”判定。
    if SAMPLES is not None:
        import replay  # type: ignore
        po = replay.partition_preview(SAMPLES.sample(9, "ordinary", 29))
        pc = replay.partition_preview(SAMPLES.sample(9, "contrast", 29))
        note(f"  外部 replay.partition_preview（仅簇大小多重集）ordinary={po} "
             f"contrast={pc}；本组件 interchangeable 分别为 True/False")
        check("外部弱预览两档均 true，与强可互换判定的差异已记录",
              lambda: assert_eq((po, pc), (True, True)))


def test_extended_golden_materials():
    note("\n[2] 随题扩展小样：外部预览对照 + focus 结论 + 两份见证")
    ord_payload = material_payload("rounds", "ordinary")
    ctr_payload = material_payload("rounds", "contrast")
    ro = analyze_extended(ord_payload)
    rc = analyze_extended(ctr_payload)
    note(f"  ext ordinary: kept={ro['naming']['kept']} mapping={ro['naming']['mapping']} "
         f"focus={ro['focus_conclusion']['status']}")
    note(f"  ext contrast: kept={rc['naming']['kept']} mapping={rc['naming']['mapping']} "
         f"focus={rc['focus_conclusion']['status']} witnesses={rc['focus_witnesses']}")

    if ROUND_PREVIEW is not None:
        prev_o = ROUND_PREVIEW.preview(9, ROUNDS.make(9, "ordinary", 29))
        prev_c = ROUND_PREVIEW.preview(9, ROUNDS.make(9, "contrast", 29))
        note(f"  外部 round_preview 读数 ordinary={prev_o} contrast={prev_c}")

        def t_preview_o():
            assert_eq(prev_o["kept"], 10)
            assert_eq(list(prev_o["one_naming"]), [0, 1, 2])
            assert_eq(ro["naming"]["kept"], prev_o["kept"])
            assert_eq(ro["naming"]["mapping"], list(prev_o["one_naming"]))
        check("扩展 ordinary 与外部 round_preview 的 one_naming/kept 完全一致",
              t_preview_o)

        def t_preview_c():
            assert_eq(prev_c["kept"], 11)
            assert_eq(list(prev_c["one_naming"]), [0, 1, 2])
            assert_eq(rc["naming"]["kept"], prev_c["kept"])
            assert_eq(rc["naming"]["mapping"], list(prev_c["one_naming"]))
        check("扩展 contrast 与外部 round_preview 的 one_naming/kept 完全一致",
              t_preview_c)

    def t_ord_focus():
        assert_eq(ro["naming"]["kept"], 10)
        assert_eq(ro["focus_conclusion"]["status"], STATUS_MAY)
        assert_eq(ro["status_counts"], {STATUS_KEEP: 1, STATUS_MAY: 4,
                                        STATUS_RENAME: 0})
        w = ro["focus_witnesses"]
        assert w is not None
        assert_eq(w["retain"]["mapping"], [1, 0, 2])
        assert_eq(w["rename"]["mapping"], [0, 1, 2])
        assert_eq(w["retain"]["kept"], 10)
        assert_eq(w["rename"]["kept"], 10)
        assert_eq(w["retain"]["mapping"][0], 1)   # p(0)=1 == focus new
        assert_eq(w["rename"]["mapping"][0], 0)    # p(0)=0 != 1
        # 暴力预言机独立确认
        ora = brute_extended_oracle(3, ord_payload["rows"], [0, 1])
        assert_eq(ora["opt"], 10)
        assert_eq(ora["focus"]["status"], STATUS_MAY)
        assert w["retain"]["mapping"] in ora["optimal"]
        assert w["rename"]["mapping"] in ora["optimal"]
    check("扩展 ordinary focus(0,1)=可能保留；两份最优见证 [1,0,2]/[0,1,2] 相反",
          t_ord_focus)

    def t_ctr_focus():
        assert_eq(rc["naming"]["kept"], 11)
        assert_eq(rc["focus_conclusion"]["status"], STATUS_RENAME)
        assert_eq(rc["focus_witnesses"], None)
        assert_eq(rc["status_counts"], {STATUS_KEEP: 3, STATUS_MAY: 0,
                                        STATUS_RENAME: 2})
        ora = brute_extended_oracle(3, ctr_payload["rows"], [0, 1])
        assert_eq(ora["opt"], 11)
        assert_eq(ora["focus"]["status"], STATUS_RENAME)
        # 唯一最优表就是 [0,1,2]
        assert_eq(len(ora["optimal"]), 1)
        assert_eq(ora["optimal"][0], [0, 1, 2])
    check("扩展 contrast focus(0,1)=必定改名；无见证；唯一最优 [0,1,2] 保留11",
          t_ctr_focus)

    # 扩展结果同样包含基础两类对计数与最小对（材料说明第 9 号扩展条款）
    def t_ext_pairs():
        bo = brute_pair_review(ord_payload["rows"])
        assert_eq((ro["split_pairs"]["count"], ro["merged_pairs"]["count"],
                   tuple(ro["split_pairs"]["lex_min_pair"]),
                   tuple(ro["merged_pairs"]["lex_min_pair"])),
                  (bo["split_count"], bo["merge_count"],
                   bo["split_min"], bo["merge_min"]))
        assert_eq((ro["split_pairs"]["count"], ro["merged_pairs"]["count"]),
                  (32, 32))
        assert_eq(ro["split_pairs"]["lex_min_pair"], [1, 13])
        assert_eq(ro["merged_pairs"]["lex_min_pair"], [1, 25])
    check("扩展 ordinary 自带基础对计数/最小对，且与暴力枚举一致 (32/32)",
          t_ext_pairs)


def test_brute_force_random_base():
    note("\n[3] 随机基础行：组件 pair_review 对暴力枚举（含非连续大编号）")
    rng = random.Random(909)
    for case in range(120):
        n = rng.randrange(0, 26)
        labels_old = rng.sample([0, 1, 2, 3, 10, 42, 100],
                                rng.randrange(1, 5))
        labels_new = rng.sample([0, 1, 2, 7, 11, 88],
                                rng.randrange(1, 5))
        # 唯一样本编号取 50000+i*3（不与簇编号空间混淆），物理顺序随后打乱。
        rows = [[50000 + i * 3, rng.choice(labels_old), rng.choice(labels_new)]
                for i in range(n)]
        rng.shuffle(rows)
        got = pair_review(rows)
        exp = brute_pair_review(rows)
        if not (got["split_pairs"]["count"] == exp["split_count"]
                and got["merged_pairs"]["count"] == exp["merge_count"]
                and (tuple(got["split_pairs"]["lex_min_pair"])
                     if got["split_pairs"]["lex_min_pair"] else None)
                == exp["split_min"]
                and (tuple(got["merged_pairs"]["lex_min_pair"])
                     if got["merged_pairs"]["lex_min_pair"] else None)
                == exp["merge_min"]
                and got["interchangeable"] == exp["interchangeable"]):
            raise AssertionError(f"random base case {case} mismatch: "
                                 f"got={got} exp={exp}")
    check("120 组随机基础输入（0..25 行、任意标签、乱序）全部与暴力枚举一致",
          lambda: None)

    # 边界：空行 / 单行 / 完全同簇 / 两两干净对应
    def t_edges():
        e0 = analyze_base([])
        assert_eq((e0["sample_count"], e0["split_pairs"]["count"],
                   e0["merged_pairs"]["count"], e0["interchangeable"]),
                  (0, 0, 0, True))
        e1 = analyze_base([[7, 3, 9]])
        assert_eq((e1["pair_total"], e1["split_pairs"]["count"],
                   e1["merged_pairs"]["count"], e1["interchangeable"]),
                  (0, 0, 0, True))
        same = analyze_base([[1, 0, 0], [2, 0, 0], [3, 1, 1]])
        assert_eq(same["interchangeable"], True)
        assert_eq(same["split_pairs"]["count"], 0)
        assert_eq(same["merged_pairs"]["count"], 0)
        cross = analyze_base([[1, 0, 0], [2, 0, 1]])
        assert_eq(cross["split_pairs"]["lex_min_pair"], [1, 2])
        assert_eq(cross["interchangeable"], False)
    check("边界：空输入、单行、干净双簇对应、最小拆开对", t_edges)


def test_brute_force_random_extended():
    note("\n[4] 随机扩展矩阵：Hungarian+SCC 全状态与见证对 k! 暴力预言机")
    rng = random.Random(20261209)
    total_cases = 0
    witness_cases = 0

    def run_case(k, w, focus):
        nonlocal total_cases, witness_cases
        rows = rows_from_matrix(w)
        payload = {"k": k, "rows": rows, "focus": focus}
        res = analyze_extended(payload)
        ora = brute_extended_oracle(k, rows, focus)
        total_cases += 1
        assert_eq(res["naming"]["kept"], ora["opt"],
                  f"opt mismatch k={k} w={w}")
        assert res["naming"]["mapping"] in ora["optimal"], \
            "canonical mapping 不在最优集合"
        # 每个实际出现单元的状态
        for rec in res["conclusions"]:
            key = (rec["old"], rec["new"])
            assert rec["samples"] == w[rec["old"]][rec["new"]]
            assert_eq(rec["status"], ora["status"][key],
                      f"status mismatch cell {key} k={k}")
        # 所有零权单元的分类也必须与预言机一致（内部全矩阵分类）
        # （结果只输出观测单元；这里通过 focus 与见证路径间接覆盖）
        fc = res["focus_conclusion"]
        assert_eq(fc["status"], ora["focus"]["status"])
        wit = res["focus_witnesses"]
        if ora["focus"]["status"] == STATUS_MAY:
            witness_cases += 1
            assert wit is not None, "possible focus 必须附两份见证"
            rmap = wit["retain"]["mapping"]
            mmap = wit["rename"]["mapping"]
            assert sorted(rmap) == list(range(k))
            assert sorted(mmap) == list(range(k))
            assert rmap in ora["optimal"], "retain 见证非最优"
            assert mmap in ora["optimal"], "rename 见证非最优"
            assert_eq(rmap[focus[0]], focus[1])
            assert mmap[focus[0]] != focus[1]
            assert_eq(wit["retain"]["kept"], ora["opt"])
            assert_eq(wit["rename"]["kept"], ora["opt"])
            # 两份见证必须是不同的完整对照表且决定相反
            assert rmap != mmap
        else:
            assert wit is None, "非 possible focus 不应附见证"

    # 结构化与极端矩阵
    run_case(1, [[5]], [0, 0])
    run_case(1, [[0]], [0, 0])
    run_case(2, [[0, 0], [0, 0]], [0, 1])          # 全零：两排列都最优
    run_case(2, [[1, 1], [1, 1]], [0, 1])          # 完全等权
    run_case(2, [[10, 0], [0, 1]], [0, 1])         # 唯一对角最优
    run_case(3, [[4, 4, 0], [4, 4, 0], [0, 0, 2]], [0, 1])  # 材料 ordinary
    run_case(3, [[5, 3, 0], [4, 4, 0], [0, 0, 2]], [0, 1])  # 材料 contrast
    run_case(4, [[3, 0, 0, 0], [0, 3, 0, 0], [0, 0, 3, 0], [0, 0, 0, 3]],
             [1, 1])                                # 唯一恒等
    run_case(4, [[0, 3, 0, 0], [0, 0, 3, 0], [0, 0, 0, 3], [3, 0, 0, 0]],
             [0, 1])                                # 唯一循环移位

    for case in range(260):
        k = rng.choice([1, 2, 3, 3, 4, 4, 5, 6, 7])
        density = rng.choice([0.15, 0.35, 0.6, 1.0])
        w = [[0] * k for _ in range(k)]
        for i in range(k):
            for j in range(k):
                if rng.random() < density:
                    w[i][j] = rng.choice([1, 1, 2, 3, 5, 10, rng.randrange(0, 9)])
        # 保证至少一个非零单元
        if not any(any(row) for row in w):
            w[rng.randrange(k)][rng.randrange(k)] = rng.randrange(1, 9)
        focus = [rng.randrange(k), rng.randrange(k)]
        run_case(k, w, focus)

    note(f"  随机/结构化扩展用例 {total_cases} 组（k<=7，暴力 k! 对照），"
         f"其中 focus=可能保留并核验双见证 {witness_cases} 组")
    check(f"{total_cases} 组扩展用例的最优值/全部状态/见证均与暴力枚举一致",
          lambda: None)


def test_invariance_relabel_shuffle():
    note("\n[5] 不变性：行重排 + 两版独立换名后映回结论一致")

    def transform_base(rows, seed):
        rng = random.Random(seed)
        new_rows = [list(r) for r in rows]
        rng.shuffle(new_rows)
        old_labels = sorted({r[1] for r in new_rows})
        new_labels = sorted({r[2] for r in new_rows})
        po_targets = list(range(100000, 100000 + len(old_labels)))
        pn_targets = list(range(200000, 200000 + len(new_labels)))
        rng.shuffle(po_targets)
        rng.shuffle(pn_targets)
        po = dict(zip(old_labels, po_targets))
        pn = dict(zip(new_labels, pn_targets))
        mapped = [[sid, po[o], pn[n]] for sid, o, n in new_rows]
        return mapped, po, pn

    # 基础三档（含 12 万 load）
    for kind in ["ordinary", "contrast", "load"]:
        rows = material_payload("samples", kind)
        orig = analyze_base(rows)
        mapped, po, pn = transform_base(rows, 700 + len(kind))
        inv_po = {v: k for k, v in po.items()}
        inv_pn = {v: k for k, v in pn.items()}
        got = analyze_base(mapped)

        def t_base_inv(kind=kind, orig=orig, got=got):
            assert_eq(got["split_pairs"]["count"], orig["split_pairs"]["count"])
            assert_eq(got["merged_pairs"]["count"], orig["merged_pairs"]["count"])
            assert_eq(got["split_pairs"]["lex_min_pair"],
                      orig["split_pairs"]["lex_min_pair"])
            assert_eq(got["merged_pairs"]["lex_min_pair"],
                      orig["merged_pairs"]["lex_min_pair"])
            assert_eq(got["interchangeable"], orig["interchangeable"])
        check(f"base {kind}：重排+独立换名后计数/最小对/可互换完全一致", t_base_inv)

    # 扩展三档（含 k=80 load）
    for kind in ["ordinary", "contrast", "load"]:
        payload = material_payload("rounds", kind)
        k = payload["k"]
        orig = analyze_extended(payload)
        rng = random.Random(800 + len(kind))
        rows = [list(r) for r in payload["rows"]]
        rng.shuffle(rows)
        po = list(range(k))
        pn = list(range(k))
        rng.shuffle(po)
        rng.shuffle(pn)
        inv_po = [0] * k
        inv_pn = [0] * k
        for i, j in enumerate(po):
            inv_po[j] = i
        for i, j in enumerate(pn):
            inv_pn[j] = i
        fo, fn = payload["focus"]
        transformed = {
            "k": k,
            "rows": [[sid, po[o], pn[n]] for sid, o, n in rows],
            "focus": [po[fo], pn[fn]],
        }
        got = analyze_extended(transformed)

        # 原始矩阵用于映回后计分
        w_orig = [[0] * k for _ in range(k)]
        for _sid, o, n in payload["rows"]:
            w_orig[o][n] += 1

        def t_ext_inv(kind=kind, orig=orig, got=got, k=k, po=po, pn=pn,
                      inv_po=inv_po, inv_pn=inv_pn, w_orig=w_orig,
                      fo=fo, fn=fn):
            assert_eq(got["naming"]["kept"], orig["naming"]["kept"])
            assert_eq(got["split_pairs"]["count"], orig["split_pairs"]["count"])
            assert_eq(got["merged_pairs"]["count"], orig["merged_pairs"]["count"])
            assert_eq(got["split_pairs"]["lex_min_pair"],
                      orig["split_pairs"]["lex_min_pair"])
            assert_eq(got["merged_pairs"]["lex_min_pair"],
                      orig["merged_pairs"]["lex_min_pair"])
            # 结论逐格映回
            orig_status = {(c["old"], c["new"]): c["status"]
                           for c in orig["conclusions"]}
            assert_eq(len(got["conclusions"]), len(orig["conclusions"]))
            for c in got["conclusions"]:
                back = (inv_po[c["old"]], inv_pn[c["new"]])
                assert back in orig_status, f"映回出现未知组合 {back}"
                assert_eq(c["status"], orig_status[back],
                          f"状态映回不一致 {back}")
            # canonical 映射映回后仍是原问题的最优表
            m_back = [inv_pn[got["naming"]["mapping"][po[i]]]
                      for i in range(k)]
            assert sorted(m_back) == list(range(k))
            score_back = sum(w_orig[i][m_back[i]] for i in range(k))
            assert_eq(score_back, orig["naming"]["kept"])
            # focus 状态与见证映回
            assert_eq(got["focus_conclusion"]["status"],
                      orig["focus_conclusion"]["status"])
            ow = orig["focus_witnesses"]
            gw = got["focus_witnesses"]
            if orig["focus_conclusion"]["status"] == STATUS_MAY:
                assert gw is not None and ow is not None
                for side, expect_match in (("retain", True), ("rename", False)):
                    mt = gw[side]["mapping"]
                    m = [inv_pn[mt[po[i]]] for i in range(k)]
                    assert sorted(m) == list(range(k))
                    assert_eq(sum(w_orig[i][m[i]] for i in range(k)),
                              orig["naming"]["kept"])
                    assert_eq(m[fo] == fn, expect_match)
            else:
                assert gw is None and ow is None
        check(f"ext {kind} (k={k})：重排+双版换名后全部结论/映射/见证映回一致",
              t_ext_inv)


def test_load_lex_pairs_sort_crosscheck():
    note("\n[6] 12 万基础负载：排序式独立实现对照最小编号对与计数")
    if SAMPLES is None:
        rows = json.loads((DATA_DIR / "base_load.json").read_text())
    else:
        rows = material_payload("samples", "load")
    res = pair_review(rows)

    def sorted_lex_pairs(rows):
        # 独立实现：按 (旧簇, 编号) / (新簇, 编号) 分组后排序扫描
        old_groups = {}
        new_groups = {}
        for sid, o, n in rows:
            old_groups.setdefault(o, []).append((sid, n))
            new_groups.setdefault(n, []).append((sid, o))
        sp = mp = None
        for g in old_groups.values():
            g.sort()
            m_sid, ref = g[0]
            for sid, n in g[1:]:
                if n != ref:
                    cand = (m_sid, sid)
                    sp = cand if sp is None or cand < sp else sp
                    break
        for g in new_groups.values():
            g.sort()
            m_sid, ref = g[0]
            for sid, o in g[1:]:
                if o != ref:
                    cand = (m_sid, sid)
                    mp = cand if mp is None or cand < mp else mp
                    break
        return sp, mp

    sp, mp = sorted_lex_pairs(rows)
    note(f"  base load: split={res['split_pairs']['count']} "
         f"pair={res['split_pairs']['lex_min_pair']}；"
         f"merge={res['merged_pairs']['count']} "
         f"pair={res['merged_pairs']['lex_min_pair']}；"
         f"interchangeable={res['interchangeable']}")

    def t():
        assert_eq(tuple(res["split_pairs"]["lex_min_pair"]), sp)
        assert_eq(tuple(res["merged_pairs"]["lex_min_pair"]), mp)
        # 对报出的最小对做直接事实核验
        rec = {sid: (o, n) for sid, o, n in rows}
        u, v = res["split_pairs"]["lex_min_pair"]
        assert rec[u][0] == rec[v][0] and rec[u][1] != rec[v][1]
        u, v = res["merged_pairs"]["lex_min_pair"]
        assert rec[u][1] == rec[v][1] and rec[u][0] != rec[v][0]
        assert_eq(res["sample_count"], 120000)
    check("base load 最小对与排序式独立实现一致，并直接核验配对事实", t)

    # 80 簇扩展负载的最小对用同一排序式独立实现交叉核验
    if ROUNDS is not None:
        ext_rows = material_payload("rounds", "load")["rows"]
    else:
        ext_rows = json.loads((DATA_DIR / "ext_load.json").read_text())["rows"]
    ext_res = pair_review(ext_rows)
    esp, emp = sorted_lex_pairs(ext_rows)
    note(f"  ext load : split={ext_res['split_pairs']['count']} "
         f"pair={ext_res['split_pairs']['lex_min_pair']}；"
         f"merge={ext_res['merged_pairs']['count']} "
         f"pair={ext_res['merged_pairs']['lex_min_pair']}")

    def t_ext():
        assert_eq(tuple(ext_res["split_pairs"]["lex_min_pair"]), esp)
        assert_eq(tuple(ext_res["merged_pairs"]["lex_min_pair"]), emp)
        assert_eq(ext_res["split_pairs"]["lex_min_pair"], [1, 2151])
        assert_eq(ext_res["merged_pairs"]["lex_min_pair"], [1, 57071])
    check("ext load 最小对 [1,2151]/[1,57071] 与排序式独立实现一致", t_ext)


def test_load_extended_structure():
    note("\n[7] 80 簇扩展负载：最优值/状态结构/见证与时间预算")
    if ROUNDS is None:
        payload = json.loads((DATA_DIR / "ext_load.json").read_text())
    else:
        payload = material_payload("rounds", "load")
    t0 = time.perf_counter()
    res = analyze_extended(payload)
    dt = (time.perf_counter() - t0) * 1000
    note(f"  ext load 单次 analyze={dt:.1f} ms；kept={res['naming']['kept']}；"
         f"status_counts={res['status_counts']}；focus={res['focus_conclusion']['status']}")

    def t_structure():
        assert_eq(res["k"], 80)
        assert_eq(res["sample_count"], 70240)
        assert_eq(len(res["conclusions"]), 640)
        # 生成器结构：160 条 430 权重边（自环 + 循环前移），480 条 3 权轻边。
        assert_eq(res["naming"]["kept"], 80 * 430)
        assert_eq(res["status_counts"],
                  {STATUS_KEEP: 0, STATUS_MAY: 160, STATUS_RENAME: 480})
        assert_eq(res["focus_conclusion"]["status"], STATUS_MAY)
        w = res["focus_witnesses"]
        assert w is not None
        assert_eq(w["retain"]["mapping"][0], 1)   # canonical 为循环前移，保留 (0,1)
        assert_eq(w["rename"]["mapping"], list(range(80)))  # 翻环得恒等
        assert_eq(w["retain"]["kept"], 34400)
        assert_eq(w["rename"]["kept"], 34400)
        # 两份见证均为合法一一对应且确实相反
        assert sorted(w["retain"]["mapping"]) == list(range(80))
        assert sorted(w["rename"]["mapping"]) == list(range(80))
        assert w["retain"]["mapping"][0] == 1
        assert w["rename"]["mapping"][0] == 0
        assert w["retain"]["mapping"] != w["rename"]["mapping"]
        # 配对计数为非负且满足恒等式
        assert res["split_pairs"]["count"] >= 0
        assert res["merged_pairs"]["count"] >= 0
        assert (res["same_old_pairs"] - res["same_in_both_pairs"]
                == res["split_pairs"]["count"])
        assert (res["same_new_pairs"] - res["same_in_both_pairs"]
                == res["merged_pairs"]["count"])
    check("ext load 结构断言：OPT=34400、160 possible/480 renamed、双见证",
          t_structure)

    # 中位耗时（同机三次，输入已在内存；与材料口径一致）
    base_rows = material_payload("samples", "load") if SAMPLES else \
        json.loads((DATA_DIR / "base_load.json").read_text())
    bt = []
    et = []
    for _ in range(3):
        t = time.perf_counter(); analyze_base(base_rows); bt.append(
            (time.perf_counter() - t) * 1000)
        t = time.perf_counter(); analyze_extended(payload); et.append(
            (time.perf_counter() - t) * 1000)
    bmed = sorted(bt)[1]
    emed = sorted(et)[1]
    note(f"  计时三次 base={[round(x, 1) for x in bt]} 中位={bmed:.1f} ms "
         f"(预算 300)")
    note(f"  计时三次 ext ={[round(x, 1) for x in et]} 中位={emed:.1f} ms "
         f"(预算 230，含全部结论与见证物化)")
    check(f"12 万基础复核中位 {bmed:.0f}ms <= 300ms",
          lambda: assert_eq(bmed <= 300.0, True, f"base median {bmed}"))
    check(f"80 簇扩展全结论+见证中位 {emed:.0f}ms <= 230ms",
          lambda: assert_eq(emed <= 230.0, True, f"ext median {emed}"))


def test_cli_subprocess():
    note("\n[8] CLI 子进程：stdin JSON -> 完整结果 JSON（两种形态）")
    if not CODE_CLI.exists():
        check("cli.py 存在", lambda: (_ for _ in ()).throw(
            AssertionError("missing cli.py")))
        return

    def run_cli(payload):
        proc = subprocess.run(
            [sys.executable, str(CODE_CLI), "-"],
            input=json.dumps(payload), capture_output=True, text=True, timeout=60)
        if proc.returncode != 0:
            raise AssertionError(f"CLI failed: {proc.stderr}")
        return json.loads(proc.stdout)

    def t():
        base = [[100, 4, 6], [2, 4, 1], [7, 8, 6], [9, 8, 1]]
        out = run_cli(base)
        assert_eq(out["mode"], "base")
        assert_eq(out["split_pairs"]["lex_min_pair"], [2, 100])
        if ROUNDS is not None:
            ext = ROUNDS.make(9, "ordinary", 29)
        else:  # 离线材料缺失时的内置等价小样（矩阵 [[4,4],[4,4]] + (2,2)=2）
            ext = {"k": 3,
                   "rows": [[1, 0, 0], [4, 0, 0], [7, 0, 0], [10, 0, 0],
                            [13, 0, 1], [16, 0, 1], [19, 0, 1], [22, 0, 1],
                            [25, 1, 0], [28, 1, 0], [31, 1, 0], [34, 1, 0],
                            [37, 1, 1], [40, 1, 1], [43, 1, 1], [46, 1, 1],
                            [49, 2, 2], [52, 2, 2]],
                   "focus": [0, 1]}
        out2 = run_cli(ext)
        assert_eq(out2["mode"], "extended")
        assert_eq(out2["naming"]["kept"], 10)
        assert out2["focus_witnesses"] is not None
        # --compact 与 --out 路径
        proc = subprocess.run(
            [sys.executable, str(CODE_CLI), str(DATA_DIR / "ext_contrast.json"),
             "--compact"], capture_output=True, text=True, timeout=60)
        assert proc.returncode == 0, proc.stderr
        parsed = json.loads(proc.stdout)
        assert_eq(parsed["focus_conclusion"]["status"], STATUS_RENAME)
    check("CLI 接受 stdin/文件、分派两种形态并输出可解析 JSON", t)


def test_api_dispatch_and_text():
    note("\n[9] 统一入口 analyze / analyze_json_text 分派")

    def t():
        assert_eq(analyze([[1, 0, 0]])["mode"], "base")
        assert_eq(analyze_json_text(json.dumps(
            {"k": 1, "rows": [[1, 0, 0]], "focus": [0, 0]}))["mode"],
            "extended")
        try:
            analyze({"unknown": 1})
        except ValueError:
            pass
        else:
            raise AssertionError("非法输入应抛 ValueError")
    check("analyze 按形态分派，非法输入报错", t)


def main():
    note("=" * 78)
    note("CODE-009 簇名复核组件 —— 本地测试（Python %s）"
         % sys.version.split()[0])
    note(f"工作根目录：{ROOT}")
    note(f"随题材料目录存在：{SAMPLE_DIR.exists()}")
    note("=" * 78)

    groups = [
        ("1 基础小样黄金读数", test_base_golden_materials),
        ("2 扩展小样与外部对照", test_extended_golden_materials),
        ("3 随机基础暴力对照", test_brute_force_random_base),
        ("4 随机扩展暴力对照", test_brute_force_random_extended),
        ("5 重排换名不变性", test_invariance_relabel_shuffle),
        ("6 12万负载最小对交叉核验", test_load_lex_pairs_sort_crosscheck),
        ("7 80簇负载结构与计时", test_load_extended_structure),
        ("8 CLI 子进程", test_cli_subprocess),
        ("9 统一入口分派", test_api_dispatch_and_text),
    ]
    for title, fn in groups:
        note(f"\n===== 测试组 {title} =====")
        try:
            fn()
        except Exception as exc:  # noqa: BLE001 - 组级隔离，保证全部跑完
            global FAIL
            FAIL += 1
            FAILURES.append(f"[组 {title}] {type(exc).__name__}: {exc}")
            print(f"  ✗ 测试组异常中止：{type(exc).__name__}: {exc}")
            import traceback
            traceback.print_exc()

    note("\n" + "=" * 78)
    note(f"结果：{PASS} 项断言组通过，{FAIL} 项失败")
    if FAILURES:
        note("失败明细：")
        for f in FAILURES:
            note("  - " + f)
    note("=" * 78)
    return 1 if FAIL else 0


if __name__ == "__main__":
    raise SystemExit(main())
