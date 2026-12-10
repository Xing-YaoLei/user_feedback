"""AI-005 -- mixed fine/coarse supervision head.

For every sample row the head returns two values (see ``fixture.reference``):

* column 0 -- the mixed supervised loss
  ``-(0.8 * log p_fine(target) + 0.2 * log P_fine(coarse == row group))``
* column 1 -- the total probability the model assigns to the *true* coarse
  class, i.e. the sum of the fine-class probabilities over **every** vocabulary
  entry whose class residue ``c % 7`` equals the sample's own residue
  ``z % 7``.  Same-group fine classes are scattered all over the vocabulary and
  the group of interest changes from row to row.

The bug this code avoids: keeping the loss looking reasonable while the coarse
probability silently drops the small terms -- e.g. by taking a softmax over a
narrowed candidate set, by renormalising inside the group, or by treating a
"coarse logit" as one gathered entry.  Here the coarse log-probability is
``log(sum_{j in group} p_j)`` with the sum over the *whole* vocabulary, so it
stays correct when the vocabulary grows from 19 to tens of thousands of
entries.

Numerics / resources
--------------------
* binary64 throughout (inputs are binary64; other float dtypes are promoted).
* The vocabulary axis is scanned in chunks of ``CHUNK`` elements; no ``(m, n)``
  temporary is ever materialised.  Every working buffer is at most ``CHUNK``
  elements, so a single ATen forward operator stays far below the 32768-byte
  budget (measured worst case ~8 KiB, and independent of the vocabulary size).
* Only PyTorch CPU tensor ops are used for the tensor arithmetic; nothing is
  routed through NumPy or external memory.  ``masked_select`` is avoided on the
  hot path because its workspace is proportional to the chunk regardless of how
  few entries match.
* ``logsumexp`` shifts are used for stability, each centred on the max of the
  *same* entry set the sum runs over.  The row max is exact and
  ``max(4x) == 4*max(x)`` exactly because 4 is a power of two.  For the coarse
  side the centre is the group's own max, exactly as the reference's
  ``torch.logsumexp(masked_fill(~same, -inf))`` does: this keeps the small
  same-group terms even when they sit far into the subnormal range relative to
  the row maximum.  Excluded entries are masked to ``-inf`` *before* ``exp``
  (masking to 0 afterwards would give ``inf * 0 == nan`` when a non-group
  logit overflows).

Public API
----------
    mixed_head(r, c, z)          -> (m, 2) float64 tensor, rows in input order
    mixed_head((r, c, z))        -> same, accepts the fixture data tuple
    forward_with_ids(r, c, z)    -> (ids, (m, 2) float64 tensor)
    MixedSupervisionHead         -> nn.Module wrapper around mixed_head
"""

from __future__ import annotations

import torch

MAX_ALLOWED_OP_BYTES = 32768
GROUP_MOD = 7
_F64 = torch.float64
_F64_BYTES = 8
_NEG_INF = float("-inf")
# Working buffers hold CHUNK = 512 float64 elements = 4096 bytes each.  The
# CPU caching allocator rounds a block up to its size class and an ATen call
# may touch two chunk-sized buffers at once, so the observed worst case is
# ~8192 bytes -- a quarter of the 32768-byte per-operator budget.
CHUNK = MAX_ALLOWED_OP_BYTES // _F64_BYTES // 8

__all__ = [
    "mixed_head",
    "forward_with_ids",
    "MixedSupervisionHead",
    "head",
    "forward",
    "solve",
    "GROUP_MOD",
    "MAX_ALLOWED_OP_BYTES",
    "CHUNK",
]


# --------------------------------------------------------------------------- #
# scratch buffers
# --------------------------------------------------------------------------- #
class _Work:
    """Scratch buffers, allocated once per call and reused for every row.

    Each holds at most ``min(CHUNK, n)`` elements -- a 4 KiB float64 staging
    buffer, a 4 KiB ``c``-typed buffer (int64) and a small bool mask -- so
    nothing scales with the vocabulary length ``n``.
    """

    __slots__ = ("logits", "rem", "maskb")

    def __init__(self, size: int, c_dtype: torch.dtype):
        self.logits = torch.empty(size, dtype=_F64)
        self.rem = torch.empty(size, dtype=c_dtype)
        self.maskb = torch.empty(size, dtype=torch.bool)


def _chunks(n: int, chunk: int):
    for lo in range(0, n, chunk):
        yield lo, min(lo + chunk, n)


# --------------------------------------------------------------------------- #
# per-row scans
# --------------------------------------------------------------------------- #
def _chunk_max(r_row: torch.Tensor, chunk: int) -> torch.Tensor:
    """Exact maximum of one row, as a 0-dim float64 tensor.

    ``amax`` on a chunk is exact for any float dtype, so converting only the
    scalar result is lossless.
    """
    row_max = None
    for lo, hi in _chunks(r_row.numel(), chunk):
        v = r_row[lo:hi].amax().to(_F64)
        row_max = v if row_max is None else torch.maximum(row_max, v)
    if row_max is None:                      # empty vocabulary
        row_max = torch.full((), _NEG_INF, dtype=_F64)
    return row_max


def _group_max(r_row, c_row, group: int, chunk: int, work: _Work):
    """Max of one row restricted to the group; ``-inf`` if the group is empty."""
    logits, rem, maskb = work.logits, work.rem, work.maskb
    out = None
    for lo, hi in _chunks(r_row.numel(), chunk):
        span = hi - lo
        e = logits[:span]
        e.copy_(r_row[lo:hi])
        r_span = rem[:span]
        b_span = maskb[:span]
        torch.remainder(c_row[lo:hi], GROUP_MOD, out=r_span)
        torch.eq(r_span, group, out=b_span)          # True where IN the group
        if bool(b_span.any()):                       # at least one group entry
            e.masked_fill_(b_span.logical_not_(), _NEG_INF)
            v = e.amax()
            out = v if out is None else torch.maximum(out, v)
    if out is None:
        return torch.full((), _NEG_INF, dtype=_F64)
    return out


def _group_logsumexp(r_row, c_row, group: int, chunk: int, work: _Work):
    """``log sum_{j in group} exp(4 x_j)``, or ``-inf`` for an empty group.

    Matches ``torch.logsumexp(fine.masked_fill(~same, -inf), 1)`` from the
    reference:

    1. take the max over the group itself,
    2. mask excluded entries to ``-inf`` *before* exponentiating (masking to 0
       after ``exp`` would turn an overflowed ``inf`` into ``inf * 0 == nan``),
    3. accumulate ``exp(4x - 4*group_max)``.

    Because the centre is the group's own max, the largest group term always
    contributes exactly ``exp(0)``: the small terms are kept even when the
    group lies hundreds of units (i.e. far into the subnormal range) below the
    row maximum.
    """
    logits, rem, maskb = work.logits, work.rem, work.maskb
    peak = _group_max(r_row, c_row, group, chunk, work)
    if bool(torch.isinf(peak)) and peak.sign() < 0:
        return peak                                  # empty group -> -inf
    max4 = peak.mul(4.0)
    total = torch.zeros((), dtype=_F64)
    for lo, hi in _chunks(r_row.numel(), chunk):
        span = hi - lo
        e = logits[:span]
        e.copy_(r_row[lo:hi])
        r_span = rem[:span]
        b_span = maskb[:span]
        torch.remainder(c_row[lo:hi], GROUP_MOD, out=r_span)
        torch.eq(r_span, group, out=b_span)
        e.masked_fill_(b_span.logical_not_(), _NEG_INF)   # excluded -> -inf
        e.mul_(4.0).sub_(max4).exp_()                     # -inf -> 0.0
        total = total + e.sum()
    return max4 + total.log()


def _row_logsumexp(r_row, chunk: int, work: _Work):
    """``log sum_j exp(4 x_j)`` over the whole row, centred on the row max.

    The row max is exact and ``max(4x) == 4*max(x)`` exactly (4 is a power of
    two), so the shift is lossless and no term of the row is dropped.
    """
    max4 = _chunk_max(r_row, chunk).mul(4.0)
    logits = work.logits
    total = torch.zeros((), dtype=_F64)
    for lo, hi in _chunks(r_row.numel(), chunk):
        span = hi - lo
        e = logits[:span]
        e.copy_(r_row[lo:hi])
        e.mul_(4.0).sub_(max4).exp_()
        total = total + e.sum()
    return max4 + total.log()


def _row_result(r_row, c_row, group: int, target: int, chunk: int, work: _Work):
    """Mixed loss and true-coarse probability for a single sample row."""
    log_group = _group_logsumexp(r_row, c_row, group, chunk, work)
    log_z = _row_logsumexp(r_row, chunk, work)        # logsumexp(4x) over row

    fine = r_row[target].to(_F64).mul(4.0) - log_z    # log_softmax[target]
    course = log_group - log_z                        # log P(true coarse)

    loss = fine.mul(0.8).add(course.mul(0.2)).neg()
    prob = course.exp()                               # total group prob
    return loss, prob


# --------------------------------------------------------------------------- #
# input handling
# --------------------------------------------------------------------------- #
def _unpack(r, c, z):
    """Accept either ``mixed_head(r, c, z)`` or ``mixed_head((r, c, z))``."""
    if c is None and z is None:
        if isinstance(r, (tuple, list)) and len(r) == 3:
            return r[0], r[1], r[2]
        raise ValueError("expected (r, c, z) or a 3-element tuple")
    return r, c, z


def _as_int_tensor(x, name):
    """Tensors pass through; integer sequences become int64 tensors."""
    if isinstance(x, torch.Tensor):
        return x
    try:
        return torch.as_tensor(x, dtype=torch.int64)
    except Exception:
        pass
    # A sequence of tensors (e.g. ``list(ids_tensor)``) needs stacking.
    try:
        elems = list(x)
        if elems and all(isinstance(e, torch.Tensor) for e in elems):
            return torch.stack(elems).to(torch.int64)
    except Exception:                                     # pragma: no cover
        pass
    raise ValueError(f"{name} must be an integer tensor or sequence")


def _validate(r, c, z):
    c = _as_int_tensor(c, "c")
    z = _as_int_tensor(z, "z")
    if not isinstance(r, torch.Tensor) or r.dim() != 2:
        raise ValueError("r must be a 2-D tensor of shape (m, n)")
    m, n = r.shape
    if c.dim() not in (1, 2):
        raise ValueError("c must be a 1-D or 2-D integer tensor")
    if c.is_floating_point() or c.dtype == torch.bool:
        raise ValueError("c must hold integer class ids")
    c2 = c if c.dim() == 2 else c.reshape(1, -1)
    if c2.shape[1] != n:
        raise ValueError("c must have n=%d columns, got %d" % (n, c2.shape[1]))
    if c2.shape[0] not in (1, m):
        raise ValueError("c must have 1 or m=%d rows, got %d" % (m, c2.shape[0]))
    ids = z.reshape(-1)
    if ids.numel() != m:
        raise ValueError("z must supply one row id per sample (m=%d)" % m)
    if ids.is_floating_point() or ids.dtype == torch.bool:
        raise ValueError("z must be an integer tensor")
    return m, n, ids, c2


# --------------------------------------------------------------------------- #
# public entry points
# --------------------------------------------------------------------------- #
def mixed_head(r, c=None, z=None) -> torch.Tensor:
    """Mixed fine/coarse supervision head.

    Parameters
    ----------
    r : (m, n) tensor of fine-class logits (before the ``* 4`` scaling).
    c : (n,), (1, n) or (m, n) integer tensor of fine class ids along the
        vocabulary axis.  Same-group classes may sit anywhere in the vocabulary.
    z : (m,) or (m, 1) integer tensor of row ids (original sample ids).  Row
        ``i``'s group is ``z_i % 7`` and its fine label ``(z_i * 11 + 2) % n``.

    Returns
    -------
    (m, 2) float64 tensor in the *same row order as the input*:
    ``[:, 0]`` mixed loss, ``[:, 1]`` true-coarse-class probability.
    """
    r, c, z = _unpack(r, c, z)
    m, n, ids, c2 = _validate(r, c, z)

    out = torch.empty((m, 2), dtype=_F64)
    if m == 0:
        return out
    work = _Work(min(CHUNK, max(n, 1)), c2.dtype)
    single_c = c2.shape[0] == 1
    for row in range(m):
        c_row = c2[0] if single_c else c2[row]
        row_id = int(ids[row].item())        # host scalar read, no workspace
        group = row_id % GROUP_MOD
        target = (row_id * 11 + 2) % n       # fine label of this sample
        loss, prob = _row_result(r[row], c_row, group, target, CHUNK, work)
        out[row, 0] = loss
        out[row, 1] = prob
    return out


def forward_with_ids(r, c=None, z=None):
    """Same as :func:`mixed_head`, plus the row ids in input order.

    The returned ids are exactly the values carried by ``z``, so a caller can
    shuffle or sub-batch rows and match the results back by original id.
    """
    r, c, z = _unpack(r, c, z)
    m, _, ids, _ = _validate(r, c, z)
    return ids.detach(), mixed_head(r, c, z)


class MixedSupervisionHead(torch.nn.Module):
    """``nn.Module`` wrapper; ``forward`` returns the (m, 2) result."""

    def forward(self, r, c=None, z=None):
        return mixed_head(r, c, z)


head = mixed_head
forward = mixed_head
solve = mixed_head


if __name__ == "__main__":                                  # tiny demo
    import fixture

    print(mixed_head(fixture.make(True, True, 13)).tolist())
