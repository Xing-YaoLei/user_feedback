import argparse
import json
from pathlib import Path
import tempfile
from datetime import timedelta

import torch
import torch.distributed as dist
import torch.multiprocessing as mp

def gather(x):
    out=[torch.empty_like(x) for _ in range(2)]
    dist.all_gather(out,x)
    return torch.stack(out)

def reference(seed, tier, rank):
    g = torch.Generator().manual_seed(seed + rank * 17)
    n = 17 if not tier else 4096
    x = torch.randint(-800, 810, (3, n, 4), generator=g)
    if tier == 2 and rank == 0:
        x[:] = torch.tensor([1, 0, 0, 1])
    modulus = 65521

    def fold(rows):
        out = []
        for row in rows.tolist():
            A, B, C, D = (1, 0, 0, 1)
            for a, b, c, d in row:
                A, B, C, D = ((a * A + b * C) % modulus, (a * B + b * D) % modulus, (c * A + d * C) % modulus, (c * B + d * D) % modulus)
            out.append([A, B, C, D])
        return torch.tensor(out)
    joined = gather(x).transpose(0, 1).reshape(3, -1, 4)
    result = fold(joined)
    words = x.numel()
    return (result, words)

def worker(rank, rendezvous, seed, tier, directory):
    torch.set_num_threads(1)
    dist.init_process_group("gloo", init_method="file://" + rendezvous, rank=rank, world_size=2,
                            timeout=timedelta(seconds=60))
    output, volume = reference(seed, tier, rank)
    dist.destroy_process_group()
    Path(directory, str(rank) + ".json").write_text(json.dumps({
        "rank": rank, "input_words_for_communication": volume,
        "shape": list(output.shape), "values": output.tolist()}))

if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("tier", type=int, choices=(0, 1, 2), nargs="?", default=0)
    p.add_argument("seed", type=int, nargs="?", default=17)
    args = p.parse_args()
    with tempfile.TemporaryDirectory() as directory:
        path = str(Path(directory, "gloo"))
        mp.spawn(worker, args=(path, args.seed, args.tier, directory), nprocs=2, join=True)
        result = [json.loads(Path(directory, str(rank) + ".json").read_text()) for rank in range(2)]
        print(json.dumps(result, ensure_ascii=False))
