// Dev microbenchmark for N26 kernel selection (not part of the graded entry).
// Generates the exact deterministic graphs from N26.cpp once, then compares
// several single-threaded bitset triangle-count kernels by median wall time
// and verifies they all produce the same per-vertex fingerprint.
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <random>
#include <vector>

using i64 = int64_t;
using u64 = uint64_t;
using Out = std::vector<u64>;

struct Input {
    std::mt19937 g;
    explicit Input(unsigned seed) : g(seed) {}
    int take(int limit) { return static_cast<int>(g() % limit); }
};

static std::vector<std::vector<char>> make_edges(int kind, unsigned seed) {
    Input rng(seed);
    const int n = kind ? 2200 : 28;
    std::vector<std::vector<char>> edges(n, std::vector<char>(n));
    for (int i = 0; i < n; ++i)
        for (int j = i + 1; j < n; ++j)
            if (rng.take(kind == 2 ? 11 : 7) == 0 || (i < 22 && j % 13 != 0))
                edges[i][j] = edges[j][i] = 1;
    return edges;
}

static u64 fingerprint(const Out& v) {
    u64 fp = 0x1f123bb5ULL;
    for (u64 x : v)
        fp ^= x + 0x9e3779b97f4a7c15ULL + (fp << 6) + (fp >> 2);
    return fp;
}

// Kernel A: canonical i<j<k bitset intersection, batched (i,j) accumulation,
// scalar fan-out for the third vertex k. Higher-only bitmap rows.
static Out kernel_A(const std::vector<std::vector<char>>& edges) {
    const int n = (int)edges.size();
    Out out(n, 0);
    const int W = (n + 63) >> 6;
    std::vector<u64> row((size_t)n * W, 0);
    for (int i = 0; i < n; ++i) {
        u64* r = row.data() + (size_t)i * W;
        for (int j = i + 1; j < n; ++j)
            if (edges[i][j]) r[j >> 6] |= 1ULL << (j & 63);
    }
    for (int i = 0; i < n; ++i) {
        const u64* ri = row.data() + (size_t)i * W;
        for (int w = 0; w < W; ++w) {
            u64 bits = ri[w];
            while (bits) {
                const int j = (w << 6) + __builtin_ctzll(bits);
                bits &= bits - 1;
                const u64* rj = row.data() + (size_t)j * W;
                const int jw = j >> 6;
                u64 cij = 0;
                for (int v = jw; v < W; ++v) {
                    u64 common = ri[v] & rj[v];
                    cij += (u64)__builtin_popcountll(common);
                    while (common) {
                        const int k = (v << 6) + __builtin_ctzll(common);
                        common &= common - 1;
                        ++out[k];
                    }
                }
                out[i] += cij;
                out[j] += cij;
            }
        }
    }
    return out;
}

// Kernel B: out[v] = 1/2 * sum_{u in N(v)} popcount(adj[v] & adj[u]).
// Full symmetric bitmap; no per-triangle scalar fan-out.
static Out kernel_B(const std::vector<std::vector<char>>& edges) {
    const int n = (int)edges.size();
    Out out(n, 0);
    const int W = (n + 63) >> 6;
    std::vector<u64> adj((size_t)n * W, 0);
    for (int i = 0; i < n; ++i) {
        u64* ri = adj.data() + (size_t)i * W;
        for (int j = i + 1; j < n; ++j) {
            if (edges[i][j]) {
                ri[j >> 6] |= 1ULL << (j & 63);
                u64* rj = adj.data() + (size_t)j * W;
                rj[i >> 6] |= 1ULL << (i & 63);
            }
        }
    }
    std::vector<int> neigh;
    for (int v = 0; v < n; ++v) {
        const u64* rv = adj.data() + (size_t)v * W;
        neigh.clear();
        for (int w = 0; w < W; ++w) {
            u64 b = rv[w];
            while (b) {
                int u = (w << 6) + __builtin_ctzll(b);
                b &= b - 1;
                neigh.push_back(u);
            }
        }
        u64 s = 0;
        for (int u : neigh) {
            const u64* ru = adj.data() + (size_t)u * W;
            u64 inter = 0;
            for (int w = 0; w < W; ++w)
                inter += (u64)__builtin_popcountll(rv[w] & ru[w]);
            s += inter;
        }
        out[v] = s / 2;
    }
    return out;
}

// Kernel C: like B but accumulate per (v,w) word across... no; variant of B
// that walks neighbor list via bitmap words and computes intersection with a
// manual unrolled popcount sum over only up to W words (same math, but the
// reduction is written with a local array of per-word counts to help scheduling).
static Out kernel_C(const std::vector<std::vector<char>>& edges) {
    const int n = (int)edges.size();
    Out out(n, 0);
    const int W = (n + 63) >> 6;
    std::vector<u64> adj((size_t)n * W, 0);
    for (int i = 0; i < n; ++i) {
        u64* ri = adj.data() + (size_t)i * W;
        for (int j = i + 1; j < n; ++j) {
            if (edges[i][j]) {
                ri[j >> 6] |= 1ULL << (j & 63);
                adj[(size_t)j * W + (i >> 6)] |= 1ULL << (i & 63);
            }
        }
    }
    for (int v = 0; v < n; ++v) {
        const u64* rv = adj.data() + (size_t)v * W;
        u64 s = 0;
        for (int w = 0; w < W; ++w) {
            u64 nb = rv[w];
            while (nb) {
                int u = (w << 6) + __builtin_ctzll(nb);
                nb &= nb - 1;
                const u64* ru = adj.data() + (size_t)u * W;
                u64 inter = 0;
                for (int q = 0; q < W; ++q)
                    inter += (u64)__builtin_popcountll(rv[q] & ru[q]);
                s += inter;
            }
        }
        out[v] = s / 2;
    }
    return out;
}

using Clock = std::chrono::steady_clock;

template <class F>
static double median_ms(F fn, int warm, int reps) {
    for (int i = 0; i < warm; ++i) fn();
    std::vector<double> t;
    t.reserve(reps);
    for (int i = 0; i < reps; ++i) {
        auto a = Clock::now();
        auto r = fn();
        auto b = Clock::now();
        (void)r;
        t.push_back(std::chrono::duration<double, std::milli>(b - a).count());
    }
    std::sort(t.begin(), t.end());
    return t[t.size() / 2];
}

int main(int argc, char** argv) {
    int kind = argc > 1 ? std::atoi(argv[1]) : 1;
    unsigned seed = argc > 2 ? std::strtoul(argv[2], nullptr, 10) : 17u;
    auto edges = make_edges(kind, seed);
    auto a = kernel_A(edges);
    auto b = kernel_B(edges);
    auto c = kernel_C(edges);
    std::cout << "n=" << edges.size() << " fpA=" << fingerprint(a)
              << " fpB=" << fingerprint(b) << " fpC=" << fingerprint(c)
              << " equalAB=" << (a == b) << " equalAC=" << (a == c) << '\n';
    std::cout << "A canonical-fanout : " << median_ms([&] { return kernel_A(edges); }, 3, 21) << " ms\n";
    std::cout << "B sum-neighbors    : " << median_ms([&] { return kernel_B(edges); }, 3, 21) << " ms\n";
    std::cout << "C sum-neighbors-flat: " << median_ms([&] { return kernel_C(edges); }, 3, 21) << " ms\n";
    return 0;
}
