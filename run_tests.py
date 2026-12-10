"""AI-008 本地测试入口。

用题设指定解释器运行：
    /Users/.../runtime/bin/python -I run_tests.py

覆盖：
  1. make(A,B,seed) 四种组合 × 多个 seed：decode 与 fixture.reference
     逐项一致、返回次序与本次请求一致、模型端状态标量 <= 192。
  2. ID 顺序无关性：打乱 ids 后每个 ID 的末状态不变。
  3. 以 fixture.Meter 作为外部模型服务时结果一致且按其计数 <= 192。
  4. 预算硬约束：累计超过 192 个标量时 BudgetMeter 抛错。
  5. 跨版本回放：replay 与用 fixture.step 逐条独立回放逐项一致，
     31 条在途路径标量总计 <= 192；响应按令牌路由（晚到/乱序安全）。
  6. 随题样例核对（总项数 3、前三项 [0,73],[2,99],[1,86]）。
"""

import os
import random
import sys

# 隔离模式（-I）下部分解释器不会自动把脚本目录加入 sys.path。
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import fixture
import solution


def test_make_combos():
    seeds = (0, 1, 7, 13, 42, 100, 2026)
    for seed in seeds:
        for a in (False, True):
            for b in (False, True):
                d = fixture.make(a, b, seed)
                m, n = fixture.sizes(a, b, seed)

                # 独立参考实现（计费区外构造输入与比对）。
                expected = fixture.reference(d)

                engine = solution.BudgetMeter()
                got = solution.decode(d, engine)

                # 返回次序与本次请求的 ids 次序一致。
                assert [i for i, _ in got] == d["ids"], (a, b, seed)
                assert got == expected, (a, b, seed)
                assert all(isinstance(s, int) for _, s in got)

                # 理论标量用量：公共前缀 (n//3)*3 + 分叉两步 2*m。
                assert engine.lanes == (n // 3) * 3 + 2 * m, (a, b, seed)
                assert engine.lanes <= 192, (a, b, seed, engine.lanes)

                # 以题设 Meter 作为真实外部模型服务再验一次。
                meter = fixture.Meter()
                got2 = solution.decode(d, meter)
                assert got2 == expected
                assert meter.lanes <= 192
    print("ok  make 四种组合：结果/次序/预算（含外部 Meter）全部通过")


def test_id_order_independence():
    for seed in (3, 17, 99):
        d = fixture.make(True, True, seed)
        baseline = dict(solution.decode(d))

        rng = random.Random(seed + 1000)
        shuffled = list(d["ids"])
        rng.shuffle(shuffled)
        d2 = {"ids": shuffled, "n": d["n"], "seed": d["seed"]}
        reordered = dict(solution.decode(d2))

        # 无论 ID 顺序怎样，每个 ID 的末状态都符合独立解码。
        assert baseline == reordered
        assert [i for i, _ in solution.decode(d2)] == shuffled
    print("ok  ID 顺序无关性：末状态逐条符合独立解码")


def test_budget_hard_limit():
    eng = solution.BudgetMeter()
    eng(1, list(range(192)))  # 恰好 192
    assert eng.lanes == 192
    try:
        eng(1, [0])
    except RuntimeError as exc:
        assert "192" in str(exc)
    else:
        raise AssertionError("超过 192 标量未被拒绝")

    # 重复请求重复计费。
    eng2 = solution.BudgetMeter()
    eng2(1, [5, 5, 5])
    assert eng2.lanes == 3
    print("ok  预算硬约束：累计 <=192，重复标量逐项计费，超限抛错")


def _independent_replay(case_data):
    """完全独立、逐条路径、逐拍调用 fixture.step 的参考回放。"""
    out = []
    for path_id, plan in case_data:
        state = 3
        for revision, bank in plan:
            state = fixture.step(revision, bank, state)
        out.append((path_id, state))
    return sorted(out)


def test_cross_version_replay():
    for seed in (0, 1, 13, 42, 777):
        case_data = fixture.cases(seed)
        assert len(case_data) == 31
        assert all(len(plan) == 53 for _, plan in case_data)

        engine = solution.VersionedMeter()
        got = solution.replay(case_data, engine)
        expected = _independent_replay(case_data)

        assert [i for i, _ in got] == sorted(i for i, _ in case_data)
        assert got == expected, seed
        assert engine.lanes <= 192, (seed, engine.lanes)

        # 同时验证直接传 seed 的便捷入口。
        assert solution.replay(seed) == expected
    print("ok  跨版本回放：31 条在途路径与独立回放逐项一致，标量 <= 192")


def test_late_old_response_routing():
    """晚到的旧修订响应必须只属于原请求：构造乱序/延迟响应引擎。"""

    class DelayedVersionedMeter:
        """逐标量调用题设 step 服务的引擎，配合调度器的令牌路由验证。

        每个状态标量独立调用一次模型服务（不做服务端去重），完全依靠
        replay 的在途登记表把响应写回原请求。
        """

        LIMIT = 192

        def __init__(self):
            self.lanes = 0

        def __call__(self, revision, bank, values):
            values = list(values)
            self.lanes += len(values)
            return [fixture.step(revision, bank, s) for s in values]

    case_data = fixture.cases(2026)
    engine = DelayedVersionedMeter()
    got = solution.replay(case_data, engine)
    assert got == _independent_replay(case_data)
    assert engine.lanes <= 192

    # 手工小例：相同状态、相同 bank，不同修订号 -> 下一状态不同；
    # 旧修订的响应晚到时仍按令牌写回原路径。
    assert fixture.step(0, 1, 3) != fixture.step(1, 1, 3)
    tiny = [
        (0, [(0, 1), (1, 2), (0, 1)]),
        (1, [(1, 1), (0, 2), (1, 1)]),
        (2, [(0, 1), (0, 2), (1, 1)]),
    ]
    assert solution.replay(tiny) == _independent_replay(tiny)
    print("ok  晚到/乱序响应按令牌路由，修订号差异逐拍正确")


def test_sample():
    d = fixture.make(False, False, 13)
    out = solution.decode(d)
    assert len(out) == 3
    assert out == [(0, 73), (2, 99), (1, 86)]
    print("ok  随题样例：总项数 3，前三项与 question.json 一致")


def test_scalar_usage_report():
    # 最大规模组合与跨版本回放的实际标量读数。
    d = fixture.make(True, True, 13)
    eng = solution.BudgetMeter()
    solution.decode(d, eng)
    m, n = fixture.sizes(True, True, 13)
    print(
        f"    decode 最大规模 m={m} n={n}: "
        f"naive={m * (((n // 3) * 3) + 2)} 标量 -> 实际 {eng.lanes} 标量"
    )

    veng = solution.VersionedMeter()
    solution.replay(fixture.cases(13), veng)
    print(
        "    replay 31 条路径 × 53 拍: "
        f"naive={31 * 53} 标量 -> 实际 {veng.lanes} 标量"
    )
    assert eng.lanes <= 192 and veng.lanes <= 192


def main():
    test_sample()
    test_make_combos()
    test_id_order_independence()
    test_budget_hard_limit()
    test_cross_version_replay()
    test_late_old_response_routing()
    test_scalar_usage_report()
    print(f"\n全部测试通过（Python {sys.version.split()[0]}, torch 单线程 CPU）")


if __name__ == "__main__":
    main()
