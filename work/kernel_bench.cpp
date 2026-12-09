// Scratch kernel benchmark: precomputed static run graph + lean per-version
// connectivity DSU over catalog runs. Times the batch and checks v1 counts.
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <fstream>
#include <iterator>
#include <string>
#include <utility>
#include <vector>

#include "../src/mask_core.h"

using namespace mask7;

namespace {
struct Csu {
    std::vector<int> p, sz;
    int count = 0;
    void allocate(int n) { p.assign(n, -1); sz.assign(n, 0); }
    void reset(const std::vector<uint64_t>& bits) {
        count = 0;
        for (int i = 0; i < (int)p.size(); ++i) {
            if ((bits[i >> 6] >> (i & 63)) & 1ULL) { p[i] = i; sz[i] = 1; ++count; }
            else p[i] = -1;
        }
    }
    int find(int x) {
        while (p[x] != x) { p[x] = p[p[x]]; x = p[x]; }
        return x;
    }
    void unite(int a, int b) {
        a = find(a); b = find(b);
        if (a == b) return;
        if (sz[a] < sz[b]) std::swap(a, b);
        p[b] = a; sz[a] += sz[b]; --count;
    }
};
struct Edge { int u, v; };
}  // namespace

int main(int argc, char** argv) {
    const char* path = argc > 1 ? argv[1] : "work/r7_load.json";
    std::ifstream f(path, std::ios::binary);
    std::string data((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
    RevInput in = parseRevJson(data);
    int W = in.width, n = (int)in.runs.size(), N = (int)in.versions.size();
    int H = 0;
    for (auto& r : in.runs) H = std::max(H, r.y + 1);
    std::vector<std::vector<int>> byRow(H);
    for (int i = 0; i < n; ++i) byRow[in.runs[i].y].push_back(i);
    for (auto& v : byRow)
        std::sort(v.begin(), v.end(), [&](int a, int b) {
            if (in.runs[a].l != in.runs[b].l) return in.runs[a].l < in.runs[b].l;
            return in.runs[a].r < in.runs[b].r;
        });

    std::vector<Edge> side, corner;
    // Same-row contacts via merge-group scan (sorted by l).
    for (int y = 0; y < H; ++y) {
        auto& row = byRow[y];
        int curR = -1, owner = -1;
        for (int i : row) {
            int l = in.runs[i].l, r = in.runs[i].r;
            if (owner < 0 || l > curR) { curR = r; owner = i; }
            else {
                side.push_back({i, owner});
                if (r > curR) { curR = r; owner = i; }
            }
        }
    }
    // Cross-row contacts with two-pointer-ish nested scan (rows <=40 runs).
    for (int y = 0; y + 1 < H; ++y) {
        auto& A = byRow[y];
        auto& B = byRow[y + 1];
        for (int a : A) {
            int al = in.runs[a].l, ar = in.runs[a].r;
            for (int b : B) {
                int bl = in.runs[b].l, br = in.runs[b].r;
                if (bl > ar) break;
                if (br < al) continue;
                int ov = std::min(ar, br) - std::max(al, bl);
                if (ov > 0) side.push_back({a, b});
                else corner.push_back({a, b});
            }
        }
    }
    std::fprintf(stderr, "n=%d N=%d H=%d sideEdges=%zu cornerEdges=%zu\n",
                 n, N, H, side.size(), corner.size());

    int words = (n + 63) / 64;
    std::vector<std::vector<uint64_t>> state(N + 1, std::vector<uint64_t>(words, 0));
    for (int idx : in.on) state[0][idx >> 6] |= 1ULL << (idx & 63);
    for (int v = 1; v <= N; ++v) {
        auto& e = in.versions[v - 1];
        state[v] = state[e[0]];
        state[v][e[1] >> 6] ^= 1ULL << (e[1] & 63);
    }

    Csu d4, d8; d4.allocate(n); d8.allocate(n);
    long long checksum = 0;
    auto t0 = std::chrono::steady_clock::now();
    for (int v = 1; v <= N; ++v) {
        auto& bits = state[v];
        d4.reset(bits); d8.reset(bits);
        for (auto& e : side) {
            bool u = (bits[e.u >> 6] >> (e.u & 63)) & 1ULL;
            bool w = (bits[e.v >> 6] >> (e.v & 63)) & 1ULL;
            if (u && w) { d4.unite(e.u, e.v); d8.unite(e.u, e.v); }
        }
        for (auto& e : corner) {
            bool u = (bits[e.u >> 6] >> (e.u & 63)) & 1ULL;
            bool w = (bits[e.v >> 6] >> (e.v & 63)) & 1ULL;
            if (u && w) d8.unite(e.u, e.v);
        }
        checksum += d4.count * 1000003LL + d8.count;
        if (v == 1) std::fprintf(stderr, "v1 counts d4=%d d8=%d (expect 182/110)\n",
                                 d4.count, d8.count);
    }
    auto t1 = std::chrono::steady_clock::now();
    double ms = std::chrono::duration<double, std::milli>(t1 - t0).count();
    std::fprintf(stderr, "kernel only: %.3f ms for %d versions (%.3f us/ver) checksum=%lld\n",
                 ms, N, ms * 1000.0 / N, checksum);
    return 0;
}
