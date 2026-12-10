"""AI-011 本地测试入口。

用法：
    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python \
        run_tests.py [-v]

覆盖：
  * 随题样例（总项数 3、前四项逐项）
  * make(A,B,seed) 四种组合 × 多 seed：整批结果与 fixture.reference 逐项一致、次序一致
  * 资源：真实请求标量逐项计数，每批累计 ≤ 384；并对比"补零"写法的超支
  * 分块：每次输入后立即产出新增窗口，逐记录与 fixture.chunk_oracle 一致
  * 分块：交错到达、乱序、单点到达时窗口顺序/个数/数值仍与独立运行一致
  * 计费：每标量只请求一次（无重复请求），分块与整批计费口径一致
"""

from __future__ import annotations

import os
import sys

# -I 会从 sys.path 移除脚本目录；本题 fixture.py 与本文件同目录，显式补回。
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import fixture
import solution

VERBOSE = "-v" in sys.argv

FAILURES: list[str] = []
CHECKS = 0


def check(cond: bool, msg: str) -> None:
    global CHECKS
    CHECKS += 1
    if not cond:
        FAILURES.append(msg)
        print(f"  FAIL {msg}")
    elif VERBOSE:
        print(f"  ok   {msg}")


def section(name: str) -> None:
    print(f"\n== {name} ==")


def combos():
    for a in (False, True):
        for b in (False, True):
            yield a, b


# --------------------------------------------------------------------------- #
section("随题样例")
d = fixture.make(False, False, 13)
got = solution.reference(d)
exp = fixture.reference(d)
check(len(got) == 3, f"结果总项数为 3（实际 {len(got)}）")
check(got[:4] == [(0, [361]), (2, [463, 300]), (1, [505])], f"前四项逐项匹配（实际 {got[:4]}）")
check([list(x) for x in got[:4]] == [[0, [361]], [2, [463, 300]], [1, [505]]],
      "前四项与题面 JSON 的列表形式一致")
check(got == exp, "样例整批与 fixture.reference 完全一致")

# --------------------------------------------------------------------------- #
section("四种 make 组合 × seed：整批逐项一致")
PAIRS = 0
for a, b in combos():
    for seed in range(0, 60):
        d = fixture.make(a, b, seed)
        exp = fixture.reference(d)
        got = solution.reference(d)
        PAIRS += 1
        if got != exp:
            check(False, f"make({a},{b},{seed}) 整批不一致")
            break
    else:
        check(True, f"make({a},{b}) 0..59 全部一致")
print(f"  比对请求/片段对：{PAIRS} 个 seed 组合")
check(PAIRS == 4 * 60, "覆盖全部四种 make 组合")

# 返回次序 = 本次请求次序
for a, b in combos():
    d = fixture.make(a, b, 7)
    check([i for i, _ in solution.reference(d)] == d["ids"], f"make({a},{b},7) 返回次序与请求一致")

# --------------------------------------------------------------------------- #
section("资源：每批累计 ≤ 384，逐标量计费")
worst = (0, None)
for a, b in combos():
    for seed in range(0, 60):
        d = fixture.make(a, b, seed)
        meter = fixture.Meter()
        solution.reference(d, engine=meter)
        real = sum(solution.fragment_length(d["n"], i) for i in d["ids"])
        if meter.lanes != real:
            check(False, f"make({a},{b},{seed}) 计费 {meter.lanes} != 真实长度和 {real}")
            break
        if meter.lanes > worst[0]:
            worst = (meter.lanes, (a, b, seed, d["n"]))
        if meter.lanes > solution.MODEL_BUDGET:
            check(False, f"make({a},{b},{seed}) 计费 {meter.lanes} 超额度")
            break
    else:
        check(True, f"make({a},{b}) 计费等于真实长度和且 ≤ 384")
print(f"  最坏单批计费：{worst[0]} 标量  @ {worst[1]}")

# 对照：fixture.reference 的补零写法会超支
naive_worst = (0, None)
for a, b in combos():
    for seed in range(0, 60):
        d = fixture.make(a, b, seed)
        m = fixture.Meter()
        fixture.reference(d, engine=m)
        if m.lanes > naive_worst[0]:
            naive_worst = (m.lanes, (a, b, seed))
print(f"  对照：补零写法最坏单批计费 {naive_worst[0]} 标量 @ {naive_worst[1]}"
      f"（额度 384，{'超支' if naive_worst[0] > 384 else '未超支'}）")
check(naive_worst[0] > solution.MODEL_BUDGET, "对照确认补零写法在本数据上确实超额")

# 额度硬约束：超额度必须报错而不是悄悄超支
try:
    solution.Encoder(fixture.Meter(), budget=4).code(0, [1, 2, 3, 4, 5])
    check(False, "超额度时应抛 BudgetExceeded")
except solution.BudgetExceeded:
    check(True, "超额度抛 BudgetExceeded")

# --------------------------------------------------------------------------- #
section("分块：逐记录与 fixture.chunk_oracle 一致（立即产出新增窗口）")
recs_total = 0
for a, b in combos():
    for seed in range(0, 40):
        d = fixture.make(a, b, seed)
        exp = [[i, out] for i, out in fixture.chunk_oracle(d, seed)]
        got = solution.chunk_oracle(d, seed)
        recs_total += len(exp)
        if got != exp:
            check(False, f"make({a},{b},{seed}) 分块逐记录不一致")
            break
    else:
        check(True, f"make({a},{b}) 分块 0..39 逐记录一致")
print(f"  比对分块记录：{recs_total} 条")

# --------------------------------------------------------------------------- #
section("分块：窗口顺序/个数/数值与独立运行一致")
for a, b in combos():
    for seed in range(0, 25):
        d = fixture.make(a, b, seed)
        solo = dict(solution.reference(d))
        acc: dict[int, list[int]] = {}
        for i, out in solution.chunk_oracle(d, seed):
            acc.setdefault(i, []).extend(out)
        if set(acc) != set(solo) or any(acc[i] != solo[i] for i in solo):
            check(False, f"make({a},{b},{seed}) 拼接结果与整批独立运行不一致")
            break
    else:
        check(True, f"make({a},{b}) 分块拼接 == 独立整批（1..24）")

# --------------------------------------------------------------------------- #
section("分块：交错/乱序/极端切片")
for a, b in combos():
    for seed in range(0, 15):
        d = fixture.make(a, b, seed)
        exp = [[i, out] for i, out in fixture.chunk_oracle(d, seed)]

        # 反向到达：把流水按 ID 分组后组间逆序，组内保持原顺序
        fw = fixture.fragments(d, seed)
        groups: dict[int, list] = {}
        order: list[int] = []
        for f in fw:
            if f[0] not in groups:
                groups[f[0]] = []
                order.append(f[0])
            groups[f[0]].append(f)
        rev = [f for i in reversed(order) for f in groups[i]]
        got = solution.decode_fragments(rev)
        flat = {}
        for i, out in got:
            flat.setdefault(i, []).extend(out)
        solo = dict(solution.reference(d))
        ok = set(flat) == set(solo) and all(flat[i] == solo[i] for i in solo)
        # 每块新增窗口数逐条等于"独立运行在该前缀长度下应新增的窗口数"
        check(ok, f"make({a},{b},{seed}) ID 逆序到达结果仍一致")

        # 逐样本到达（最细切片）
        fine = []
        for i in d["ids"]:
            vals = solution.fragment_values(d["n"], i)
            acc = []
            for pos, v in enumerate(vals):
                fine.append((i, pos, [v], pos == len(vals) - 1))
        mids = {}
        for i, out in solution.decode_fragments(fine):
            mids.setdefault(i, []).extend(out)
        check(all(mids[i] == solo[i] for i in solo), f"make({a},{b},{seed}) 逐样本到达结果一致")
        if not ok:
            break

# 立即性：给定任意前缀块，本次返回值恰为新增窗口（不多不少、不提前）
section("分块：立即性（凑齐即返回，不提前不滞后）")
for a, b in combos():
    for seed in range(0, 10):
        d = fixture.make(a, b, seed)
        stream = fixture.fragments(d, seed)
        dec = solution.StreamDecoder()
        seen_len: dict[int, int] = {}
        emitted: dict[int, int] = {}
        ok = True
        for fid, pos, chunk, end in stream:
            _, out = dec.push(fid, pos, chunk, end)
            prev = seen_len.get(fid, 0)
            seen_len[fid] = prev + len(chunk)
            stride = solution.fragment_stride(fid)
            # 该前缀下应有的窗口起点总数
            want_total = len(solution._window_starts(seen_len[fid], stride))
            got_total = emitted.get(fid, 0) + len(out)
            # 已输出起点必须是前 got_total 个起点（顺序升序，不跳号）
            starts = list(solution._window_starts(seen_len[fid], stride))[:got_total]
            if got_total != want_total or len(starts) != got_total:
                ok = False
                break
            # 数值核对：窗口值作用在编码后的值上（fixture.reference 的同一算式）
            raw = solution.fragment_values(d["n"], fid)[: seen_len[fid]]
            coded = [((v * 17 + fid % 2 * 31 + 19) % 257) for v in raw]
            expect_vals = [sum(coded[j : j + 3]) for j in starts]
            if out != expect_vals[emitted.get(fid, 0):]:
                ok = False
                break
            emitted[fid] = got_total
        check(ok, f"make({a},{b},{seed}) 每块输出 = 新增窗口（立即性）")

# --------------------------------------------------------------------------- #
section("计费：每标量只请求一次（分块口径）")
for a, b in combos():
    for seed in range(0, 20):
        d = fixture.make(a, b, seed)
        meter = fixture.Meter()
        solution.chunk_oracle(d, seed, engine=meter)
        real = sum(solution.fragment_length(d["n"], i) for i in d["ids"])
        if meter.lanes != real:
            check(False, f"make({a},{b},{seed}) 分块计费 {meter.lanes} != 真实长度和 {real}")
            break
        if meter.lanes > solution.MODEL_BUDGET:
            check(False, f"make({a},{b},{seed}) 分块计费超额度")
            break
    else:
        check(True, f"make({a},{b}) 分块计费 = 真实长度和（无重复请求），≤ 384")

# 重复请求会重复计费：确认我们没有这种模式
section("计费：重复请求重复计费（反向确认）")
busy = fixture.Meter()
busy(0, [1, 2, 3])
busy(0, [1, 2, 3])
check(busy.lanes == 6, "同一请求发两次计费 6（服务端语义如此）")
m = fixture.Meter()
solution.reference(fixture.make(True, True, 34), engine=m)
check(m.lanes == 292, f"make(True,True,34) 计费 292（实际 {m.lanes}）")

# --------------------------------------------------------------------------- #
section("分块：任意切分（含跨块窗口/重叠边界）")


def inline_oracle(frags):
    """题面分块语义的独立复刻（直接照抄 fixture.chunk_oracle 的算式）。"""
    clocks = {}
    emits = []
    for i, pos, chunk, end in frags:
        x = clocks.setdefault(i, [])
        x.extend(chunk)
        step = 2 + i % 2
        out = []
        for j in range(0, len(x) - 2, step):
            if pos < j + 3 <= len(x):
                out.append(sum(((q * 17 + i % 2 * 31 + 19) % 257 for q in x[j : j + 3])))
        emits.append([i, out])
    return emits


import random as _random

for a, b in combos():
    for seed in range(0, 12):
        d = fixture.make(a, b, seed)
        rng = _random.Random(9000 + seed)
        # 随机切分：切点任意（1..len），仍然按 ID 乱序交错
        frags = []
        for i in d["ids"]:
            vals = solution.fragment_values(d["n"], i)
            pos = 0
            pending = list(vals)
            while True:
                take = rng.choice([1, 1, 2, 3, 5, 8, 13, len(pending) or 1])
                take = min(take, len(pending))
                frags.append([i, pos, pending[:take], take == len(pending)])
                pending = pending[take:]
                pos += take
                if not pending:
                    break
        # 交错：按随机键排序（同 ID 内部相对顺序保持不变）
        keyed = []
        for f in frags:
            keyed.append((rng.random(), f))
        # 保证同 ID 内部有序：按 (首次出现顺序的随机 id 权重, 该 id 内序号)
        groups: dict[int, list] = {}
        for f in frags:
            groups.setdefault(f[0], []).append(f)
        order = list(groups)
        rng.shuffle(order)
        interleaved = []
        idx = {i: 0 for i in groups}
        while any(idx[i] < len(groups[i]) for i in groups):
            live = [i for i in groups if idx[i] < len(groups[i])]
            i = rng.choice(live)
            interleaved.append(groups[i][idx[i]])
            idx[i] += 1

        exp = inline_oracle(interleaved)
        got = solution.decode_fragments(interleaved)
        check([list(x) for x in got] == [list(x) for x in exp],
              f"make({a},{b},{seed}) 任意切分逐记录一致")

        solo = dict(solution.reference(d))
        acc: dict[int, list] = {}
        for i, out in got:
            acc.setdefault(i, []).extend(out)
        check(set(acc) == set(solo) and all(acc[i] == solo[i] for i in solo),
              f"make({a},{b},{seed}) 任意切分拼接 == 独立整批")

# --------------------------------------------------------------------------- #
section("最长片段 + 许多极短片段 合批")
# 构造：少量 i%11==0 的超长片段（n 条）与大量 4 长极短片段混合
for seed in range(0, 10):
    ids = list(range(30))
    _random.Random(seed).shuffle(ids)
    d = {"ids": ids, "n": 47 + seed % 7, "seed": seed}
    exp = fixture.reference(d)
    m = fixture.Meter()
    got = solution.reference(d, engine=m)
    check(got == exp, f"长+极短合批 seed={seed} 结果一致")
    real = sum(solution.fragment_length(d["n"], i) for i in d["ids"])
    check(m.lanes == real <= solution.MODEL_BUDGET,
          f"长+极短合批 seed={seed} 计费 {m.lanes} = 真实长度和且 ≤384")
    naive = fixture.Meter()
    fixture.reference(d, engine=naive)
    check(m.lanes < naive.lanes,
          f"长+极短合批 seed={seed} 计费 {m.lanes} 优于补零写法 {naive.lanes}")
    # 分块也应一致
    check([list(x) for x in solution.chunk_oracle(d, seed)] ==
          [list(x) for x in fixture.chunk_oracle(d, seed)],
          f"长+极短合批 seed={seed} 分块一致")

# --------------------------------------------------------------------------- #
section("调用签名兼容")
d = fixture.make(False, False, 13)
m1 = fixture.Meter()
r1 = solution.chunk_oracle(d, 13, m1)
check(m1.lanes == sum(solution.fragment_length(d["n"], i) for i in d["ids"]),
      "chunk_oracle(d, seed, engine) 使用给定 engine 计费")
m2 = fixture.Meter()
r2 = solution.chunk_oracle(d, engine=m2)
check(r2 == r1 and m2.lanes == m1.lanes, "chunk_oracle(d, engine=...) 省略 seed 时用 d['seed']")
m3 = fixture.Meter()
r3 = solution.chunk_oracle(d, m3)
check(r3 == r1 and m3.lanes == m1.lanes, "chunk_oracle(d, engine) 第二位置参数传 engine 亦可")

# --------------------------------------------------------------------------- #
section("尾部：不足 3 个有效时刻的窗口没有输出（不多给尾窗）")
tail_bad = None
for a, b in combos():
    for seed in range(0, 40):
        d = fixture.make(a, b, seed)
        n = d["n"]
        for i in d["ids"]:
            length = solution.fragment_length(n, i)
            stride = solution.fragment_stride(i)
            for j in solution._window_starts(length, stride):
                if j + 3 > length:            # 窗口越过真实长度 → 多给尾窗
                    tail_bad = (a, b, seed, i, j, length)
check(tail_bad is None, f"没有任何窗口越过真实长度（违例 {tail_bad}）")

# 逐 ID 窗口个数与 fixture 完全一致（含尾部截断）
cnt_bad = None
for a, b in combos():
    for seed in range(0, 40):
        d = fixture.make(a, b, seed)
        exp = dict(fixture.reference(d))
        got = dict(solution.reference(d))
        for i in exp:
            if len(exp[i]) != len(got[i]):
                cnt_bad = (a, b, seed, i, len(exp[i]), len(got[i]))
check(cnt_bad is None, f"每个 ID 的窗口个数与独立运行一致（违例 {cnt_bad}）")

# 对照：naive 的 range(0,length,stride) 会多给多少尾窗
extra = 0
for a, b in combos():
    for seed in range(0, 40):
        d = fixture.make(a, b, seed)
        n = d["n"]
        for i in d["ids"]:
            length = solution.fragment_length(n, i)
            stride = solution.fragment_stride(i)
            extra += len(list(range(0, length, stride))) - len(list(range(0, length - 2, stride)))
print(f"  对照：range(0,length,stride) 写法会多出 {extra} 个尾窗")
check(extra > 0, "对照确认'多给尾窗'确实是本数据上的真实陷阱")

# --------------------------------------------------------------------------- #
section("分块：非连续 / 乱序到达（尾部先到、头部后到）")
d = {"ids": [0, 11, 5], "n": 20, "seed": 3}
solo = dict(solution.reference(d))
frags2 = []
for i in d["ids"]:
    vals = solution.fragment_values(d["n"], i)
    frags2.append([i, 0, vals[:2], False])
    frags2.append([i, len(vals) - 1, vals[-1:], True])       # 尾部先到
    frags2.append([i, 2, vals[2:-1], len(vals) <= 3])
dec2 = solution.StreamDecoder()
acc2: dict[int, list] = {}
for f in frags2:
    fid, out = dec2.push(*f)
    acc2.setdefault(fid, []).extend(out)
check(acc2 == solo, f"尾部先到的乱序到达仍与独立运行一致（实际 {acc2}）")

# --------------------------------------------------------------------------- #
print()
if FAILURES:
    print(f"FAILED: {len(FAILURES)} / {CHECKS} 项检查未通过")
    for f in FAILURES:
        print("  -", f)
    sys.exit(1)
print(f"PASSED: {CHECKS} 项检查全部通过")
print(f"  单批最坏计费 {worst[0]}/384 标量（补零写法为 {naive_worst[0]}）")
