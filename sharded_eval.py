#!/usr/bin/env python3
"""AI-014 -- sharded segmentation evaluation over Gloo (two CPU processes).

Conventions (public, mirrored from ``fixture.py``)
-------------------------------------------------
* A shard is ``m`` rows x ``n_rank`` columns of pixels; each pixel is a pair
  ``[x, y]`` of integer labels in ``[-1, 4]``.
* ``-1`` is the ignore value.  A pixel takes part in the comparison for a
  given pair of shards only when *both* its labels are non-negative.
* Classes are ``0 .. CLASSES-1`` (``CLASSES = 5``).  For every class we report
  two integer counts, in class order, even when the class never occurs:

      intersection[c] = #{pixels : x == c and y == c}
      union[c]        = #{pixels : x == c or  y == c}

Result layout on rank 0: ``[[inter0, union0], [inter1, union1], ...]`` with
exactly ``CLASSES`` items; a class that never appears keeps its slot as
``[0, 0]``.

Wire format (rank 1 -> rank 0), one logical batch
-------------------------------------------------
    message 1, tag TAG_LEN : int64[1]      -> byte length of message 2 (80)
    message 2, tag TAG_DATA: int64[2*C]    -> interleaved intersection/union

Total application payload per batch is ``8 + 80 = 88`` bytes, measured on the
wire including the agreed int64 length word.  The budget is 4096 bytes, so the
headroom is 93%.  Only aggregated counts ever leave a worker; pixels never do.

Reverse channel (rank 0 -> rank 1)
----------------------------------
    message, tag TAG_ACK: int64[1] -> protocol ack (a sync token, no samples)

The reverse channel exists only so rank 1 can tell that rank 0 has consumed
its counts; it carries one int64 constant and nothing derived from pixels.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import sys
import time
from dataclasses import dataclass
from datetime import timedelta

import torch
import torch.distributed as dist

torch.set_num_threads(1)

CLASSES = 5
IGNORE = -1
LABEL_MIN = -1
LABEL_MAX = CLASSES - 1

#: number of int64 values in the aggregated payload: (inter, union) per class
PAYLOAD_INTS = 2 * CLASSES
#: bytes of the aggregated payload
PAYLOAD_BYTES = PAYLOAD_INTS * 8
#: application payload budget for all rank1 -> rank0 traffic of one batch
APP_BYTE_BUDGET = 4096

TAG_LEN = 0
TAG_DATA = 1
TAG_ACK = 2

#: value of the reverse-channel sync token (never sample data)
ACK_TOKEN = 1


# --------------------------------------------------------------------------
# shard construction
# --------------------------------------------------------------------------
def shard_shape(a: bool, b: bool, seed: int) -> tuple[int, int]:
    """Rows/columns of a shard, exactly as ``fixture.make`` defines them."""
    m = 28 + seed % 5 if a else 3
    n = 78 + seed % 7 if b else 5
    return m, n


def own_shard(a: bool, b: bool, seed: int, rank: int) -> list[list[list[int]]]:
    """Build *only* this rank's shard.

    ``fixture.make`` draws both shards from one sequential RNG.  A worker must
    not hold the other side's pixels, so we replay the identical draw order and
    keep only the pixels belonging to ``rank``; the other side's draws are
    discarded as they are produced.  ``tests`` assert that the retained pixels
    are byte-identical to ``fixture.make(a, b, seed)[rank]``.
    """
    m, n = shard_shape(a, b, seed)
    g = random.Random(seed)
    kept: list[list[list[int]]] = []
    for r in (0, 1):
        rows: list[list[list[int]]] = []
        for _ in range(m):
            row: list[list[int]] = []
            for _ in range(n - r):
                x = g.randrange(LABEL_MIN, LABEL_MAX + 1)
                y = g.randrange(LABEL_MIN, LABEL_MAX + 1)
                if r == rank:
                    row.append([x, y])
            if r == rank:
                rows.append(row)
        if r == rank:
            kept = rows
    return kept


def shard_digest(shard: list[list[list[int]]]) -> str:
    """Content digest used by the verification harness (no torch needed)."""
    h = hashlib.sha256()
    h.update(b"pro244/ai-014;")
    h.update(len(shard).to_bytes(4, "little"))
    for row in shard:
        h.update(len(row).to_bytes(4, "little"))
        buf = bytearray((x + 1) | ((y + 1) << 3) for x, y in row)
        h.update(bytes(buf))
    return h.hexdigest()


# --------------------------------------------------------------------------
# counting
# --------------------------------------------------------------------------
def flatten_shard(shard: list[list[list[int]]]) -> list[list[int]]:
    """Row-structured shard -> flat list of ``[x, y]`` pixels."""
    return [pixel for row in shard for pixel in row]


def counts_from_shard(shard: list[list[list[int]]]) -> torch.Tensor:
    return counts_from_pairs(flatten_shard(shard))


def counts_from_pairs(pairs: list[list[int]]) -> torch.Tensor:
    """Return int64[2*CLASSES] = interleaved (intersection, union) per class.

    ``pairs`` is a *flat* sequence of ``[x, y]`` pixels; use
    :func:`flatten_shard` for a row-structured shard.
    """
    out = torch.zeros(PAYLOAD_INTS, dtype=torch.int64)
    if not pairs:
        return out
    t = torch.as_tensor(pairs, dtype=torch.int64)
    if t.dim() != 2 or t.shape[1] != 2:
        raise ValueError(f"expected (N, 2) pixels, got shape {tuple(t.shape)}")
    x, y = t[:, 0], t[:, 1]
    keep = (x >= 0) & (y >= 0)          # ignore on either side drops the pixel
    x = x[keep]
    y = y[keep]
    if x.numel() == 0:
        return out
    if int(x.max()) >= CLASSES or int(y.max()) >= CLASSES:
        raise ValueError("label outside the public 0..4 class range")
    inter = torch.bincount(x[x == y], minlength=CLASSES)
    union = (torch.bincount(x, minlength=CLASSES)
             + torch.bincount(y, minlength=CLASSES)
             - inter)
    out[0::2] = inter.to(torch.int64)
    out[1::2] = union.to(torch.int64)
    return out


# --------------------------------------------------------------------------
# distributed run
# --------------------------------------------------------------------------
@dataclass
class Config:
    a: bool = False
    b: bool = False
    seed: int = 13
    batches: int = 1
    backend: str = "gloo"
    master_addr: str = "127.0.0.1"
    master_port: int = 29500


def _tensor_bytes(t: torch.Tensor) -> int:
    return int(t.numel() * t.element_size())


def _init(cfg: Config, rank: int, world: int) -> None:
    if cfg.backend != "gloo":
        raise ValueError("this task is specified on the Gloo backend")
    dist.init_process_group(
        backend=cfg.backend,
        init_method=f"tcp://{cfg.master_addr}:{cfg.master_port}",
        rank=rank,
        world_size=world,
        timeout=timedelta(seconds=120),
    )


def run(cfg: Config, rank: int, world: int) -> dict:
    """Execute one evaluation run; returns a JSON-able info dict."""
    if world != 2:
        raise ValueError(f"expected exactly 2 ranks, got {world}")
    t0 = time.perf_counter()
    _init(cfg, rank, world)
    try:
        local = torch.zeros(PAYLOAD_INTS, dtype=torch.int64)
        shapes: list[list[int]] = []
        digests: list[str] = []
        for i in range(cfg.batches):
            shard = own_shard(cfg.a, cfg.b, cfg.seed + i, rank)
            shapes.append([len(shard), len(shard[0]) if shard else 0])
            digests.append(shard_digest(shard))
            local += counts_from_shard(shard)

        info: dict = {
            "rank": rank,
            "world": world,
            "backend": dist.get_backend(),
            "shard_shapes": shapes,
            "shard_digests": digests,
            "local_counts": [int(v) for v in local.tolist()],
            "batches": cfg.batches,
            "app_bytes": 0,
            "reverse_bytes": 0,
        }

        if rank == 1:
            header = torch.tensor([PAYLOAD_BYTES], dtype=torch.int64)
            data = local.contiguous()
            sent = _tensor_bytes(header) + _tensor_bytes(data)
            if sent > APP_BYTE_BUDGET:
                raise RuntimeError("aggregated payload would exceed the budget")
            dist.send(header, dst=0, tag=TAG_LEN)
            dist.send(data, dst=0, tag=TAG_DATA)
            info["app_bytes"] = sent
            ack = torch.empty(1, dtype=torch.int64)
            dist.recv(ack, src=0, tag=TAG_ACK)
            info["ack"] = int(ack.item())
            info["reverse_bytes"] = _tensor_bytes(ack)
        else:
            header = torch.empty(1, dtype=torch.int64)
            dist.recv(header, src=1, tag=TAG_LEN)
            nbytes = int(header.item())
            if nbytes % 8 or nbytes // 8 != PAYLOAD_INTS:
                raise RuntimeError(f"bad length word: {nbytes}")
            if 8 + nbytes > APP_BYTE_BUDGET:
                raise RuntimeError("peer exceeded the 4096-byte budget")
            remote = torch.empty(nbytes // 8, dtype=torch.int64)
            dist.recv(remote, src=1, tag=TAG_DATA)
            info["app_bytes"] = _tensor_bytes(header) + _tensor_bytes(remote)
            total = local + remote
            info["result"] = [
                [int(total[2 * c]), int(total[2 * c + 1])] for c in range(CLASSES)
            ]
            dist.send(torch.tensor([ACK_TOKEN], dtype=torch.int64), dst=1, tag=TAG_ACK)
            info["reverse_bytes"] = 8

        dist.barrier()
    finally:
        dist.destroy_process_group()

    info["elapsed_ms"] = round((time.perf_counter() - t0) * 1000.0, 1)
    return info


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------
def _parse(argv: list[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--a", type=int, choices=(0, 1), default=0,
                   help="1 = long-mask config (28+seed%%5 rows)")
    p.add_argument("--b", type=int, choices=(0, 1), default=0,
                   help="1 = wide-mask config (78+seed%%7 columns)")
    p.add_argument("--seed", type=int, default=13)
    p.add_argument("--batches", type=int, default=1)
    p.add_argument("--backend", default="gloo")
    p.add_argument("--master-addr", default=os.environ.get("MASTER_ADDR", "127.0.0.1"))
    p.add_argument("--master-port", type=int, default=int(os.environ.get("MASTER_PORT", "29500")))
    p.add_argument("--metrics", default="")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse(sys.argv[1:] if argv is None else argv)
    rank = int(os.environ.get("RANK", "0"))
    world = int(os.environ.get("WORLD_SIZE", "2"))
    cfg = Config(a=bool(args.a), b=bool(args.b), seed=args.seed,
                 batches=args.batches, backend=args.backend,
                 master_addr=args.master_addr, master_port=args.master_port)
    info = run(cfg, rank, world)
    if rank == 0:
        # stdout carries exactly the reference-shaped result
        print(json.dumps(info["result"]), flush=True)
    if args.metrics:
        with open(args.metrics, "w", encoding="utf-8") as fh:
            json.dump(info, fh, sort_keys=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
