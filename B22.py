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
    g = torch.Generator().manual_seed(seed + rank * 41)
    m = 41 if not tier else 39000
    x = torch.randint(-21, 22, (3, m), generator=g).double()
    if rank:
        x *= 7 if tier != 2 else 0.125
    cap = torch.tensor([100.0, 29.0, 510.0], dtype=torch.double)
    z = gather(x)
    totals = z.square().sum((0, 2))
    words = x.numel()
    result = x * (cap / totals.clamp_min(1).sqrt()).clamp_max(1.0)[:, None]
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
