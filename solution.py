"""AI-015 分布式嵌入行梯度汇总（两个 CPU 进程，Gloo 后端）。

协议（rank 1 -> rank 0，单批一次性应用）：
  1. 一个 int64 长度字张量，元素个数 1，取值 k = rank1 聚合后触碰过的行数；
  2. 一个 int64 扁平数据张量，长度 3*k，按 [row, grad_sum, last_clock] 顺序排列，
     row 升序。
两个张量均为 int64，应用数据有效载荷 = 8 + 24*k 字节（含长度通知）。
行号取自 (i + j // 3) % 11，全局至多 11 行，故有效载荷上限为 8 + 24*11 = 272 字节，
远低于 8192 字节预算。

反向通道（rank 0 -> rank 1）仅承载一个 int64 同步确认字，不承载任何样本。

每个进程只构造并持有自己 rank 的样本分片，互不共享。
"""

import argparse
import json
import os
import random
from datetime import timedelta

import torch
import torch.distributed as dist

torch.set_num_threads(1)

WORLD_SIZE = 2
# 行号约定公开：(i + j // 3) % 11，全表至多 11 行。
MAX_ROWS = 11
BUDGET_BYTES = 8192
INT64_BYTES = 8
TRIPLE_WIDTH = 3


def dims(a, b, seed):
    """与 fixture.make 完全一致的形状约定。"""
    m = 28 + seed % 5 if a else 3
    n = 78 + seed % 7 if b else 5
    return m, n


def make_shard(a, b, seed, rank):
    """只生成指定 rank 的那一片样本。

    与 fixture.build 的逐元素随机数顺序保持一致：rank 1 在取数前先丢弃
    rank 0 会消耗的 m*n 个随机数，使两片各自与参考程序中对应分片逐笔相同。
    """
    m, n = dims(a, b, seed)
    rng = random.Random(seed)
    if rank == 1:
        for _ in range(m * n):
            rng.randrange(-2, 3)
    return [
        [
            [(i + j // 3) % 11, rng.randrange(-2, 3), rank * 100000 + i * n + j]
            for j in range(n - rank)
        ]
        for i in range(m)
    ]


def aggregate(shard):
    """本地分片按行聚合：整数梯度求和 + 最近逻辑时刻取 max。

    被触碰过的行即使梯度和恰好为 0 也保留记录，与从未触碰的行天然区分
    （后者根本不会出现在字典中）。返回 {row: [grad_sum, last_clock]}。
    """
    accum = {}
    for seq in shard:
        for row, grad, clock in seq:
            if row in accum:
                accum[row][0] += grad
                if clock > accum[row][1]:
                    accum[row][1] = clock
            else:
                accum[row] = [grad, clock]
    return accum


def to_triples(accum):
    """聚合字典 -> 按行号排列的 [row, grad_sum, last_clock] 列表。"""
    return [[row, accum[row][0], accum[row][1]] for row in sorted(accum)]


def merge(local_accum, remote_triples):
    """将 rank 1 的逐行三元组并入 rank 0 本地聚合，语义与 fixture.reference 相同。"""
    merged = {row: list(store) for row, store in local_accum.items()}
    for row, grad_sum, last_clock in remote_triples:
        if row in merged:
            merged[row][0] += grad_sum
            if last_clock > merged[row][1]:
                merged[row][1] = last_clock
        else:
            merged[row] = [grad_sum, last_clock]
    return to_triples(merged)


def run_rank(rank, a, b, seed, master_addr, master_port, out_dir):
    os.environ["MASTER_ADDR"] = master_addr
    os.environ["MASTER_PORT"] = str(master_port)
    dist.init_process_group(
        backend="gloo",
        rank=rank,
        world_size=WORLD_SIZE,
        timeout=timedelta(seconds=30),
    )
    try:
        # 每个进程只构造、只持有自己的样本分片。
        shard = make_shard(a, b, seed, rank)
        local_accum = aggregate(shard)

        if rank == 1:
            triples = to_triples(local_accum)
            k = len(triples)
            # 消息 1：约定的 int64 长度字。
            length_word = torch.tensor([k], dtype=torch.int64)
            # 消息 2：int64 扁平三元组数据。
            if k:
                payload = torch.tensor(
                    [v for triple in triples for v in triple], dtype=torch.int64
                )
            else:
                payload = torch.empty(0, dtype=torch.int64)
            dist.send(length_word, dst=0)
            dist.send(payload, dst=0)

            length_bytes = length_word.numel() * INT64_BYTES
            data_bytes = payload.numel() * INT64_BYTES
            stats = {
                "direction": "rank1->rank0",
                "messages": [
                    {"role": "int64_length_word", "elements": 1, "bytes": length_bytes},
                    {
                        "role": "int64_triples_flat",
                        "elements": payload.numel(),
                        "triples": k,
                        "bytes": data_bytes,
                    },
                ],
                "total_application_payload_bytes": length_bytes + data_bytes,
                "budget_bytes": BUDGET_BYTES,
                "within_budget": length_bytes + data_bytes <= BUDGET_BYTES,
                "reverse_channel": {
                    "direction": "rank0->rank1",
                    "role": "sync_ack_only_no_samples",
                    "elements": 1,
                    "bytes": INT64_BYTES,
                },
            }
            os.makedirs(out_dir, exist_ok=True)
            with open(os.path.join(out_dir, "stats_rank1.json"), "w") as f:
                json.dump(stats, f, indent=2)

            # 反向通道：仅同步，不承载样本。
            ack = torch.zeros(1, dtype=torch.int64)
            dist.recv(ack, src=0)
            return stats

        # rank 0
        length_word = torch.zeros(1, dtype=torch.int64)
        dist.recv(length_word, src=1)
        k = int(length_word.item())
        payload = torch.zeros(k * TRIPLE_WIDTH, dtype=torch.int64)
        dist.recv(payload, src=1)
        remote_triples = [
            [int(payload[3 * i]), int(payload[3 * i + 1]), int(payload[3 * i + 2])]
            for i in range(k)
        ]

        result = merge(local_accum, remote_triples)
        os.makedirs(out_dir, exist_ok=True)
        with open(os.path.join(out_dir, "result_rank0.json"), "w") as f:
            json.dump(result, f)

        # 反向同步确认：一个 int64 字，不含任何样本数据。
        dist.send(torch.ones(1, dtype=torch.int64), dst=1)
        return result
    finally:
        dist.destroy_process_group()


def main():
    parser = argparse.ArgumentParser(description="AI-015 Gloo 双进程嵌入行梯度汇总")
    parser.add_argument("--rank", type=int, required=True, choices=(0, 1))
    parser.add_argument("--a", type=int, required=True)
    parser.add_argument("--b", type=int, required=True)
    parser.add_argument("--seed", type=int, required=True)
    parser.add_argument("--master-addr", default="127.0.0.1")
    parser.add_argument("--master-port", type=int, required=True)
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    a = bool(args.a)
    b = bool(args.b)
    out = run_rank(
        args.rank, a, b, args.seed, args.master_addr, args.master_port, args.out_dir
    )
    if args.rank == 0:
        print(json.dumps(out))
    else:
        print(json.dumps({"rank1_stats": out}))


if __name__ == "__main__":
    main()
