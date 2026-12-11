"""Fast, exact batch solver for AI-20261211-B16.

Semantics (mirrors the per-pair reference in B16.py):
  For each image with visible width ``a`` and height ``b`` and each pair of
  half-open prediction boxes A, B given as (x1, y1, x2, y2):

      clip(r)  = (max(0, r[0]), max(0, r[1]), min(a, r[2]), min(b, r[3]))
      area(x)  = max(0, x[2] - x[0]) * max(0, x[3] - x[1])
      common   = area(intersection(clip(A), clip(B)))
      result   = [area(clip(A)) + area(clip(B)) - common, common]

  Flipped endpoints (x2 < x1 or y2 < y1) survive clipping as flipped, so the
  ``max(0, ...)`` clamp treats them as empty.  Touching edges yield zero
  overlap.  Everything is integer arithmetic, so the output is exact.
"""

import numpy as np
import torch

torch.set_num_threads(1)


def _compute_object(box_np, img_np):
    """Exact big-integer fallback (same math, Python ints via object dtype)."""
    box = box_np.astype(object)
    img = img_np.astype(object)
    W = img[:, 0, None, None]
    H = img[:, 1, None, None]
    x1, y1, x2, y2 = box[..., 0], box[..., 1], box[..., 2], box[..., 3]
    cx1 = np.maximum(x1, 0)
    cy1 = np.maximum(y1, 0)
    cx2 = np.minimum(x2, W)
    cy2 = np.minimum(y2, H)
    w = np.maximum(cx2 - cx1, 0)
    h = np.maximum(cy2 - cy1, 0)
    area = w * h
    iw = np.maximum(np.minimum(cx2[..., 0], cx2[..., 1]) - np.maximum(cx1[..., 0], cx1[..., 1]), 0)
    ih = np.maximum(np.minimum(cy2[..., 0], cy2[..., 1]) - np.maximum(cy1[..., 0], cy1[..., 1]), 0)
    common = iw * ih
    union = area[..., 0] + area[..., 1] - common
    out = np.empty(union.shape + (2,), dtype=object)
    out[..., 0] = union
    out[..., 1] = common
    return torch.from_numpy(out.astype(np.int64))


def compute(box, image):
    """Vectorized exact batch computation.

    Parameters
    ----------
    box : torch.Tensor | np.ndarray, shape (n, p, 2, 4), integer
    image : torch.Tensor | np.ndarray, shape (n, 2), integer  (width, height)

    Returns
    -------
    torch.Tensor, shape (n, p, 2), dtype int64
        ``[..., 0]`` merged (union) area, ``[..., 1]`` common (intersection) area.
    """
    box_np = box.detach().cpu().numpy() if isinstance(box, torch.Tensor) else np.asarray(box)
    img_np = image.detach().cpu().numpy() if isinstance(image, torch.Tensor) else np.asarray(image)

    if box_np.dtype != np.int64:
        box_np = box_np.astype(np.int64, copy=False)
    if img_np.dtype != np.int64:
        img_np = img_np.astype(np.int64, copy=False)

    # The reference uses unbounded Python ints; keep int64 exactness by falling
    # back to the object path only when products could overflow int64.
    if box_np.size and img_np.size:
        # avoid np.abs on int64 min (overflows); use min/max directly
        bound = int(max(box_np.max(), img_np.max(), -box_np.min(), -img_np.min()))
        # clip keeps coords in [0, W] with W <= bound, so area <= bound**2 and
        # union <= 2*bound**2; keep 2*bound**2 < 2**63
        if bound >= 1_000_000_000:
            return _compute_object(box_np, img_np)

    # (n, 1, 1) broadcast against (n, p, 2)
    W = img_np[:, 0, None, None]
    H = img_np[:, 1, None, None]

    x1 = box_np[..., 0]
    y1 = box_np[..., 1]
    x2 = box_np[..., 2]
    y2 = box_np[..., 3]

    # clip into the visible range
    cx1 = np.maximum(x1, 0)
    cy1 = np.maximum(y1, 0)
    cx2 = np.minimum(x2, W)
    cy2 = np.minimum(y2, H)

    w = cx2 - cx1
    h = cy2 - cy1
    np.maximum(w, 0, out=w)
    np.maximum(h, 0, out=h)
    area = w * h  # (n, p, 2)

    # intersection of the two clipped boxes of each pair
    ix1 = np.maximum(cx1[..., 0], cx1[..., 1])
    iy1 = np.maximum(cy1[..., 0], cy1[..., 1])
    ix2 = np.minimum(cx2[..., 0], cx2[..., 1])
    iy2 = np.minimum(cy2[..., 0], cy2[..., 1])
    iw = ix2 - ix1
    ih = iy2 - iy1
    np.maximum(iw, 0, out=iw)
    np.maximum(ih, 0, out=ih)
    common = iw * ih  # (n, p)

    union = area[..., 0] + area[..., 1] - common

    out = np.empty(union.shape + (2,), dtype=np.int64)
    out[..., 0] = union
    out[..., 1] = common
    return torch.from_numpy(out)


def solve(inputs):
    """Adapter for the fixture dict returned by ``B16.fixture``."""
    return compute(inputs["box"], inputs["image"])


if __name__ == "__main__":
    import argparse
    import json
    from statistics import median
    from time import perf_counter_ns

    import B16

    p = argparse.ArgumentParser()
    p.add_argument("tier", type=int, choices=(0, 1, 2), nargs="?", default=0)
    p.add_argument("seed", type=int, nargs="?", default=17)
    p.add_argument("--repeats", type=int, default=1)
    p.add_argument("--all", action="store_true")
    args = p.parse_args()

    inputs, _ = B16.fixture(args.seed, args.tier)
    box, image = inputs["box"], inputs["image"]

    readings = []
    for _ in range(args.repeats):
        start = perf_counter_ns()
        result = solve(inputs).numpy()
        readings.append((perf_counter_ns() - start) / 1e6)

    values = result.tolist() if args.all else result.ravel()[:12].tolist()
    print(json.dumps(dict(shape=list(result.shape), values=values,
                          reference_ms=median(readings)),
                     ensure_ascii=False, allow_nan=False))
