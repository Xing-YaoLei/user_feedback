#!/usr/bin/env python3
"""Scratch independent oracle for AI-20261211-N26.

Replicates std::mt19937 (libc++/libstdc++ init_genrand + twist) and the exact
deterministic graph generation of the supplied N26.cpp, then counts per-vertex
triangles with two independent big-int formulations and reports fingerprints.
Not part of the graded entry point (run_tests.py is).
"""
import sys

MASK = (1 << 64) - 1
GOLDEN = 0x9E3779B97F4A7C15


class MT19937:
    def __init__(self, seed):
        self.mt = [0] * 624
        self.mt[0] = seed & 0xFFFFFFFF
        for i in range(1, 624):
            self.mt[i] = (1812433253 * (self.mt[i - 1] ^ (self.mt[i - 1] >> 30)) + i) & 0xFFFFFFFF
        self.idx = 624

    def gen(self):
        if self.idx >= 624:
            mt = self.mt
            for i in range(624):
                y = (mt[i] & 0x80000000) | (mt[(i + 1) % 624] & 0x7FFFFFFF)
                mt[i] = mt[(i + 397) % 624] ^ (y >> 1)
                if y & 1:
                    mt[i] ^= 0x9908B0DF
            self.idx = 0
        y = self.mt[self.idx]
        self.idx += 1
        y ^= y >> 11
        y ^= (y << 7) & 0x9D2C5680
        y ^= (y << 15) & 0xEFC60000
        y ^= y >> 18
        return y & 0xFFFFFFFF


def make_adj(kind, seed):
    rng = MT19937(seed)
    n = 2200 if kind else 28
    mod = 11 if kind == 2 else 7
    adj = [0] * n
    edges = 0
    for i in range(n):
        for j in range(i + 1, n):
            if (rng.gen() % mod) == 0 or (i < 22 and j % 13 != 0):
                adj[i] |= 1 << j
                adj[j] |= 1 << i
                edges += 1
    return n, adj, edges


def count_canonical(n, adj):
    """i<j<k enumeration via big-int bitsets; returns out and total triangles."""
    out = [0] * n
    total = 0
    for i in range(n):
        hi = adj[i] & ~((1 << (i + 1)) - 1)
        bits = hi
        while bits:
            b = bits & -bits
            j = b.bit_length() - 1
            bits ^= b
            common = adj[i] & adj[j] & ~((1 << (j + 1)) - 1)
            c = common.bit_count()
            if c:
                out[i] += c
                out[j] += c
                total += c
                cb = common
                while cb:
                    kb = cb & -cb
                    k = kb.bit_length() - 1
                    cb ^= kb
                    out[k] += 1
    return out, total


def count_per_vertex_sum(n, adj):
    """out[v] = 1/2 * sum_{u in N(v)} |N(v) cap N(u)| (Algorithm B)."""
    out = [0] * n
    for v in range(n):
        s = 0
        nb = adj[v]
        bits = nb
        while bits:
            b = bits & -bits
            u = b.bit_length() - 1
            bits ^= b
            s += (adj[v] & adj[u]).bit_count()
        assert s % 2 == 0
        out[v] = s // 2
    return out


def fingerprint(values):
    fp = 0x1F123BB5
    for v in values:
        fp ^= (v + GOLDEN + ((fp << 6) & MASK) + (fp >> 2)) & MASK
        fp &= MASK
    return fp


if __name__ == "__main__":
    cases = [(0, 17), (1, 17), (2, 17), (1, 1), (1, 42), (2, 7), (0, 3), (1, 20261212)]
    for kind, seed in cases:
        n, adj, edges = make_adj(kind, seed)
        out_a, total = count_canonical(n, adj)
        out_b = count_per_vertex_sum(n, adj)
        assert out_a == out_b, (kind, seed)
        fp = fingerprint(out_a)
        print(f"kind={kind} seed={seed} n={n} edges={edges} triangles={total} "
              f"fp={fp} maxout={max(out_a)} preview={out_a[:12]}")
