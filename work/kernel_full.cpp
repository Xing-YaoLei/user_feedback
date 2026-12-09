// Full prototype of the lean revision engine: precomputed static run graph,
// per-version connectivity DSU over catalog runs, and exact geometry stats
// computed only for the queried component. Emits the same R protocol.
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <fstream>
#include <iterator>
#include <string>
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

// Exact (first, area, perimeter) of the union of `members` catalog runs.
struct Stats { int first; long long area, perim; };
Stats componentStats(const RevInput& in, const std::vector<std::vector<int>>& byRow,
                     const std::vector<char>& isMember, int W, int H) {
    // Canonical merge per row (byRow is column-sorted).
    std::vector<int> CL, CR, CF, rowStart(H + 1);
    for (int y = 0; y < H; ++y) {
        rowStart[y] = (int)CL.size();
        int curL = 0, curR = 0; bool have = false;
        for (int i : byRow[y]) {
            if (!isMember[i]) continue;
            int l = in.runs[i].l, r = in.runs[i].r;
            if (!have) { curL = l; curR = r; have = true; }
            else if (l <= curR) { curR = std::max(curR, r); }
            else { CL.push_back(curL); CR.push_back(curR); CF.push_back(y * W + curL); curL = l; curR = r; }
        }
        if (have) { CL.push_back(curL); CR.push_back(curR); CF.push_back(y * W + curL); }
        rowStart[y + 1] = (int)CL.size();
    }
    int M = (int)CL.size();
    std::vector<long long> pm(M);
    long long area = 0; int first = 1 << 30;
    for (int s = 0; s < M; ++s) {
        int len = CR[s] - CL[s];
        area += len;
        first = std::min(first, CF[s]);
        pm[s] = 2LL * len + 2;
    }
    for (int y = 0; y + 1 < H; ++y) {
        for (int a = rowStart[y]; a < rowStart[y + 1]; ++a) {
            for (int b = rowStart[y + 1]; b < rowStart[y + 2]; ++b) {
                int al = CL[a], ar = CR[a], bl = CL[b], br = CR[b];
                if (bl > ar) break;
                if (br < al) continue;
                int ov = std::min(ar, br) - std::max(al, bl);
                if (ov > 0) { pm[a] -= ov; pm[b] -= ov; }
            }
        }
    }
    long long perim = 0;
    for (long long x : pm) perim += x;
    return {first, area, perim};
}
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
            return in.runs[a].r != in.runs[b].r ? in.runs[a].r < in.runs[b].r : a < b;
        });
    std::vector<Edge> side, corner;
    for (int y = 0; y < H; ++y) {
        auto& row = byRow[y];
        int curR = -1, owner = -1;
        for (int i : row) {
            int l = in.runs[i].l, r = in.runs[i].r;
            if (owner < 0 || l > curR) { curR = r; owner = i; }
            else { side.push_back({i, owner}); if (r > curR) { curR = r; owner = i; } }
        }
    }
    for (int y = 0; y + 1 < H; ++y) {
        for (int a : byRow[y]) {
            int al = in.runs[a].l, ar = in.runs[a].r;
            for (int b : byRow[y + 1]) {
                int bl = in.runs[b].l, br = in.runs[b].r;
                if (bl > ar) break;
                if (br < al) continue;
                int ov = std::min(ar, br) - std::max(al, bl);
                if (ov > 0) side.push_back({a, b});
                else corner.push_back({a, b});
            }
        }
    }
    int words = (n + 63) / 64;
    std::vector<std::vector<uint64_t>> state(N + 1, std::vector<uint64_t>(words, 0));
    for (int idx : in.on) state[0][idx >> 6] |= 1ULL << (idx & 63);
    for (int v = 1; v <= N; ++v) {
        auto& e = in.versions[v - 1];
        state[v] = state[e[0]];
        state[v][e[1] >> 6] ^= 1ULL << (e[1] & 63);
    }

    Csu d4, d8; d4.allocate(n); d8.allocate(n);
    std::vector<char> member(n);
    std::string out;
    out.reserve((size_t)N * 40);
    auto t0 = std::chrono::steady_clock::now();
    for (int v = 1; v <= N; ++v) {
        auto& bits = state[v];
        int q = in.versions[v - 1][2];
        bool qOn = (bits[q >> 6] >> (q & 63)) & 1ULL;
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
        int qr4 = qOn ? d4.find(q) : -1;
        int qr8 = qOn ? d8.find(q) : -1;
        Stats s4{ -1, 0, 0 }, s8{ -1, 0, 0 };
        if (qOn) {
            std::fill(member.begin(), member.end(), 0);
            for (int i = 0; i < n; ++i)
                if (((bits[i >> 6] >> (i & 63)) & 1ULL) && d4.find(i) == qr4) member[i] = 1;
            s4 = componentStats(in, byRow, member, W, H);
            std::fill(member.begin(), member.end(), 0);
            for (int i = 0; i < n; ++i)
                if (((bits[i >> 6] >> (i & 63)) & 1ULL) && d8.find(i) == qr8) member[i] = 1;
            s8 = componentStats(in, byRow, member, W, H);
        }
        if (qOn) {
            out += "R " + std::to_string(v) + " 4 " + std::to_string(d4.count) + ' ' +
                   std::to_string(s4.first) + ' ' + std::to_string(s4.area) + ' ' +
                   std::to_string(s4.perim) + '\n';
            out += "R " + std::to_string(v) + " 8 " + std::to_string(d8.count) + ' ' +
                   std::to_string(s8.first) + ' ' + std::to_string(s8.area) + ' ' +
                   std::to_string(s8.perim) + '\n';
        } else {
            out += "R " + std::to_string(v) + " 4 " + std::to_string(d4.count) + " -1 0 0\n";
            out += "R " + std::to_string(v) + " 8 " + std::to_string(d8.count) + " -1 0 0\n";
        }
    }
    auto t1 = std::chrono::steady_clock::now();
    double ms = std::chrono::duration<double, std::milli>(t1 - t0).count();
    std::fwrite(out.data(), 1, out.size(), stdout);
    std::fprintf(stderr, "full prototype: %.3f ms (%.3f us/ver), out=%zu bytes\n",
                 ms, ms * 1000.0 / N, out.size());
    return 0;
}
