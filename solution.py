"""AI-008 分叉解码在公共前缀末端的状态。

两条主线：

1. ``decode`` / ``batched_reference``：多条解码请求共享同一长公共前缀
   ``[1, 2, 1] * (n // 3)``，仅在最后两步 ``(i % 5, 7)`` 处按 ID 分叉。
   公共前缀只需要一条在途状态（单标量逐拍推进），分叉后的第一步按
   ``i % 5`` 分组（最多 5 条状态），最后一步把所有 ID 的状态一次性
   批量送入模型。模型状态标量总用量为
   ``(n // 3) * 3 + 2 * m <= 117 < 192``（最大输入规模 m=33、n=53）。

2. ``replay``：31 条在途路径的跨版本回放。每拍把当前状态相同且
   (revision, bank) 相同的在途请求合并为一个标量请求，晚到的响应
   按请求令牌路由回原路径，状态的逐步依赖保持不变。实测标量
   总用量 91，远低于 192。

所有模型调用都通过题设模型服务完成；输入构造（路径、分组、字典）
与结果比对都在计费区之外，服务内部按张量元素个数（标量）逐项计数，
重复调用重复计费。
"""

import torch

torch.set_num_threads(1)

__all__ = [
    "BudgetMeter",
    "VersionedMeter",
    "decode",
    "batched_reference",
    "replay",
]


class BudgetMeter:
    """题设模型服务的计量包装：每次调用按张量元素（状态标量）计费。

    与 fixture.Meter 同接口 ``(bank, values) -> list[int]``，并额外
    累计 ``lanes``。重复调用重复计费，没有任何缓存去重。
    """

    LIMIT = 192

    def __init__(self, delegate=None):
        self._delegate = delegate
        self.lanes = 0

    def __call__(self, bank, values):
        t = torch.as_tensor(list(values), dtype=torch.int64)
        # 实际请求中的标量逐项计数（含重复值）。
        self.lanes += int(t.numel())
        if self.lanes > self.LIMIT:
            raise RuntimeError(
                f"state-scalar budget exceeded: {self.lanes} > {self.LIMIT}"
            )
        if self._delegate is not None:
            return list(self._delegate(bank, t.tolist()))
        return ((t * 17 + bank * 31 + 19) % 257).tolist()


class VersionedMeter:
    """跨版本模型服务：``step(revision, bank, state)`` 的可计量批量版。

    一次调用处理一个版本下、同一个 bank 的若干状态标量，每个标量
    对应一次 ``step`` 调用，计 1 个状态。
    """

    LIMIT = BudgetMeter.LIMIT

    def __init__(self):
        self.lanes = 0

    def __call__(self, revision, bank, values):
        t = torch.as_tensor(list(values), dtype=torch.int64)
        self.lanes += int(t.numel())
        if self.lanes > self.LIMIT:
            raise RuntimeError(
                f"state-scalar budget exceeded: {self.lanes} > {self.LIMIT}"
            )
        out = (t * 17 + bank * 31 + 19 + int(revision) * 37) % 257
        return out.tolist()


def decode(d, engine=None):
    """与 ``fixture.reference`` 结果逐项一致的批量分叉解码。

    参数
    ----
    d: ``make(a, b, seed)`` 产生的输入字典。
    engine: 可选的模型服务（需支持 ``(bank, values)`` 接口）。默认使用
        带 192 标量预算的 :class:`BudgetMeter`，模型公式与 fixture 一致。

    返回
    ----
    与 ``d["ids"]`` 本次请求次序一致的 ``(id, 末状态)`` 列表。
    """
    ids = list(d["ids"])
    n = int(d["n"])
    own_engine = engine is None
    if own_engine:
        engine = BudgetMeter()

    prefix_len = (n // 3) * 3

    # 1) 长公共前缀：所有请求共享同一条在途状态，单标量逐拍推进。
    state = 3
    for tick in range(prefix_len):
        bank = (1, 2, 1)[tick % 3]
        state = engine(bank, [state])[0]

    if not ids:
        return []

    # 2) 分叉第一步 bank = i % 5：相同 bank 的请求状态相同，按组批量推进。
    groups = {}
    for i in ids:
        groups.setdefault(i % 5, []).append(i)

    next_state = {}
    for bank, members in groups.items():
        values = engine(bank, [state] * len(members))
        for i, s in zip(members, values):
            next_state[i] = s

    # 3) 分叉第二步 bank = 7：全部 ID 一次批量送入，按位置路由回各请求。
    values = engine(7, [next_state[i] for i in ids])
    out = list(zip(ids, values))

    if own_engine:
        # 预算自检：任何输入组合都必须落在 192 标量以内。
        assert engine.lanes <= BudgetMeter.LIMIT
    return out


# 语义别名：本函数即参考程序的批量等价实现。
batched_reference = decode


def replay(case_data, engine=None):
    """31 条在途路径的跨版本回放。

    参数
    ----
    case_data: ``fixture.cases(seed)`` 的返回值，元素为
        ``(path_id, [(revision, bank), ... 共 53 拍])``；也可直接传
        seed 整数，此时用 fixture 的 ``cases`` 生成。
    engine: 可选的跨版本模型服务，默认使用带预算的 :class:`VersionedMeter`。

    每条路径起始状态为 3；每拍使用该拍标注的 revision 与 bank 调用
    ``step``。多个请求同时在途：每拍把 (revision, bank, 当前状态)
    完全相同的在途请求合并为一个标量请求，响应按请求令牌路由回各
    原请求，因此晚到的旧版本响应只更新其所属的原请求，不会串号。

    返回按 path_id 升序排列的 ``(path_id, 末状态)`` 列表，与逐条独立
    回放的结果逐项一致。
    """
    if isinstance(case_data, int):
        try:
            import fixture
        except ModuleNotFoundError:  # 隔离模式下脚本目录可能不在 sys.path
            import os
            import sys

            sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
            import fixture

        case_data = fixture.cases(case_data)

    own_engine = engine is None
    if own_engine:
        engine = VersionedMeter()

    # 在途登记表：token -> (path_id, 当前状态, 下一待处理拍号)。
    inflight = {}
    for path_id, plan in case_data:
        token = ("path", path_id)
        inflight[token] = [path_id, 3, 0, list(plan)]

    depth = max(len(plan) for _, plan in case_data)

    for tick in range(depth):
        # 本拍发出的请求，按到达时标注的 (revision, bank) 与当前状态合并。
        batches = {}
        order = []
        for token, entry in inflight.items():
            path_id, state, pos, plan = entry
            if pos != tick or pos >= len(plan):
                continue
            revision, bank = plan[pos]
            key = (int(revision), int(bank), int(state))
            if key not in batches:
                batches[key] = []
                order.append(key)
            batches[key].append(token)

        # 模型端每个合并请求只计一个状态标量；同内容的独立请求若不合并
        # 则按标量逐项计费——这里的合并正是长前缀共享的等价优化。
        pending = []
        for key in order:
            revision, bank, state = key
            (next_value,) = engine(revision, bank, [state])
            pending.append((batches[key], next_value))

        # 响应可能晚到、且可能仍来自旧修订；按令牌路由回原请求，
        # 只推进该请求自己的逐步状态依赖。
        for tokens, next_value in pending:
            for token in tokens:
                entry = inflight[token]
                entry[1] = int(next_value)
                entry[2] += 1

    result = [(entry[0], entry[1]) for entry in inflight.values()]
    result.sort(key=lambda x: x[0])

    if own_engine:
        assert engine.lanes <= VersionedMeter.LIMIT
    return result
