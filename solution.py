"""AI-013 跨进程接缝处的CTC空白

两个独立 CPU 进程(Gloo,world_size=2):
  - rank 1 只持有自己的帧路径,本地折叠后把 [k, f, L...] 编码发给 rank 0;
    k   = 本地 CTC 折叠(去重去空白)后的长度
    f   = 本侧路径的首帧原始标签(空白为 0,空路径为 -1)
    L   = 本地折叠结果
  - rank 0 只持有自己的帧路径,收到后按接缝规则拼合:
      若 rank0 末帧原始标签 la == f 且 la != 0 -> 同一标签跨接缝合并,只出一次
      否则(含 la==0 或 f==0,即接缝处确有空白)      -> 直接拼接
    结果与完整逐帧解码 groupby(a+b) 去空白逐项一致。

反向通道(rank0 -> rank1)只用 barrier 做同步,不承载样本。
应用数据:1 个 int64 长度字 + 负载,合计 <= 3072 字节。
"""

import json

import torch
import torch.distributed as dist

torch.set_num_threads(1)

BLANK = 0


def local_collapse(row):
    """单侧 CTC 折叠:合并相邻重复,丢弃空白。"""
    out = []
    prev = None
    for v in row:
        if v != prev:
            prev = v
            if v != BLANK:
                out.append(v)
    return out


def encode_rank1(paths):
    """rank 1:把本侧全部路径编码成一个 int64 词列表。"""
    words = []
    for row in paths:
        collapsed = local_collapse(row)
        first = row[0] if row else -1  # 首帧原始标签;空路径记 -1
        words.append(len(collapsed))
        words.append(first)
        words.extend(collapsed)
    return words


def merge_row(a_row, first_b, collapsed_b):
    """rank 0:拼合本侧路径 a_row 与对侧折叠结果,得到完整逐帧解码。"""
    left = local_collapse(a_row)
    if a_row and first_b > 0 and a_row[-1] == first_b:
        # 接缝两侧是同一非空白标签且中间无空白 -> 合并,只出一次
        return left + collapsed_b[1:]
    # 其余情形(接缝有空白、标签不同、或一侧为空)直接拼接
    return left + collapsed_b


def decode_rank0(paths, words):
    out = []
    pos = 0
    for row in paths:
        k, first_b = words[pos], words[pos + 1]
        pos += 2
        collapsed_b = words[pos:pos + k]
        pos += k
        out.append(merge_row(row, first_b, collapsed_b))
    assert pos == len(words), "payload 未恰好消费完"
    return out


def worker(rank, world_size, a, b, seed, port, result_path):
    import fixture  # 随题输入生成器,公开约定

    dist.init_process_group(
        "gloo", init_method=f"tcp://127.0.0.1:{port}", rank=rank, world_size=world_size
    )
    try:
        paths = fixture.make(a, b, seed)[rank]  # 每端只取自己的样本片
        if rank == 1:
            words = encode_rank1(paths)
            head = torch.tensor([len(words)], dtype=torch.int64)
            dist.send(head, dst=0)  # 约定的 int64 长度通知
            if words:
                dist.send(torch.tensor(words, dtype=torch.int64), dst=0)
            dist.barrier()  # 反向通道仅同步
        else:
            head = torch.empty(1, dtype=torch.int64)
            dist.recv(head, src=1)
            n = int(head.item())
            payload_bytes = 8 + 8 * n
            body = torch.empty(n, dtype=torch.int64)
            if n:
                dist.recv(body, src=1)
            output = decode_rank0(paths, body.tolist())
            dist.barrier()  # 反向通道仅同步
            with open(result_path, "w") as fh:
                json.dump({"output": output, "payload_bytes": payload_bytes}, fh)
    finally:
        dist.destroy_process_group()
