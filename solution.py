"""向量化分桶累加（含每桶可重复重置）。

语义与 B06.py 中的逐条参考实现完全一致：
- 记录按行内固定列顺序到达；每行维护 w 个桶的有符号和。
- 桶号非负的记录才有效，负桶号（如 -1、-2）不产生任何变化。
- reset 为真的有效记录使该桶当时的和归零，且该记录自身的 credit 不入账。
- 同一桶可反复重置；最终值只包含该桶最后一次重置之后、且非重置记录的增量。
- 输出为形状 (n, w) 的 int64 张量，未出现 / 归零后无增量的桶结果为 0。

实现全程单线程、纯张量算子（torch.set_num_threads(1)），
无 Python 层逐记录循环，输入驻留内存后的准备与结果组装均计入一次 solve 调用。
"""

import torch

torch.set_num_threads(1)


def solve(index, credit, reset, w=None):
    """批处理参考逻辑的向量化等价实现。

    参数
    ----
    index  : LongTensor, 形状 (n, k)，取值范围包含负桶号与 [0, w)。
    credit : LongTensor, 形状 (n, k)，有符号增量。
    reset  : BoolTensor, 形状 (n, k)，是否为重置记录。
    w      : 桶数；为 None 时由 index 的最大有效桶号推断。

    返回
    ----
    LongTensor, 形状 (n, w)，每行每桶的最终和。
    """
    if w is None:
        w = int(index.max().item()) + 1

    n, k = index.shape
    # 负桶号不参与任何写入；统一 clamp 到 0 作为安全下标，
    # 对应位置的 payload 恒为 0，不会污染 0 号桶。
    safe_index = index.clamp(min=0)
    positions = torch.arange(k, device=index.device, dtype=index.dtype)
    positions = positions.expand(n, k)

    valid = index >= 0
    reset_valid = reset & valid

    # 每个 (行, 桶) 的最后一次重置列号；未重置则保持 -1。
    # amax 归约与遍历顺序无关，重复下标的结果确定且精确。
    reset_pos = torch.where(
        reset_valid, positions, positions.new_full((), -1)
    )
    last_reset = index.new_full((n, w), -1)
    last_reset.scatter_reduce_(
        1, safe_index, reset_pos, reduce="amax", include_self=True
    )

    # 记录所属桶的最后重置位置；仅“有效、非重置、晚于最后重置”的增量入账。
    gathered = last_reset.gather(1, safe_index)
    contribute = valid & (~reset) & (positions > gathered)
    payload = torch.where(contribute, credit, torch.zeros_like(credit))

    out = torch.zeros((n, w), dtype=credit.dtype, device=credit.device)
    out.scatter_add_(1, safe_index, payload)
    return out


def _main():
    import argparse
    import json
    import statistics
    import sys
    from pathlib import Path
    from time import perf_counter_ns

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import B06  # 复用随题基线的可重放数据生成器

    p = argparse.ArgumentParser()
    p.add_argument("tier", type=int, choices=(0, 1, 2), nargs="?", default=0)
    p.add_argument("seed", type=int, nargs="?", default=17)
    p.add_argument("--repeats", type=int, default=1)
    p.add_argument("--all", action="store_true")
    args = p.parse_args()

    data, _ = B06.fixture(args.seed, args.tier)
    index, credit, reset, w = data["index"], data["credit"], data["reset"], data["w"]

    readings = []
    for _ in range(args.repeats):
        start = perf_counter_ns()
        result = solve(index, credit, reset, w)
        readings.append((perf_counter_ns() - start) / 1e6)

    values = result.tolist() if args.all else result.ravel()[:12].tolist()
    print(
        json.dumps(
            dict(
                shape=list(result.shape),
                values=values,
                fast_ms=statistics.median(readings),
            ),
            ensure_ascii=False,
            allow_nan=False,
        )
    )


if __name__ == "__main__":
    _main()
