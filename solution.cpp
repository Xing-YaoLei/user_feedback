#include <algorithm>
#include <array>
#include <cassert>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <limits>
#include <map>
#include <numeric>
#include <random>
#include <string>
#include <tuple>
#include <unordered_map>
#include <utility>
#include <vector>

using i64 = int64_t;
using u64 = uint64_t;
using VI = std::vector<int>;
using VL = std::vector<i64>;
using Out = std::vector<u64>;

struct Input {
    std::mt19937 g;
    explicit Input(unsigned seed) : g(seed) {}
    int take(int limit) { return static_cast<int>(g() % limit); }
};

template <class Test>
int bench(int argc, char** argv, Test test) {
    const int variant = argc > 1 ? std::atoi(argv[1]) : 0;
    const unsigned seed = argc > 2 ? std::strtoul(argv[2], nullptr, 10) : 17;
    const int repeats = argc > 3 ? std::atoi(argv[3]) : 3;
    const bool print_results = argc > 4 && (std::string(argv[4]) == "values" || std::string(argv[4]) == "all");
    const auto work = test(variant, seed);
    using Clock = std::chrono::steady_clock;
    std::vector<double> slow_ms, fast_ms;
    Out expected;
    for (int i = 0; i < repeats; ++i) {
        const auto start = Clock::now();
        auto result = work(false);
        const auto stop = Clock::now();
        slow_ms.push_back(std::chrono::duration<double, std::milli>(stop-start).count());
        if (i == 0) expected = std::move(result);
        else if (result != expected) return 41;
    }
    std::sort(slow_ms.begin(),slow_ms.end());
    std::sort(fast_ms.begin(),fast_ms.end());
    u64 fingerprint = 0x1f123bb5ULL;
    for (const auto value : expected) {
        fingerprint ^= value + 0x9e3779b97f4a7c15ULL + (fingerprint << 6) + (fingerprint >> 2);
    }
    std::cout << expected.size() << ' ' << fingerprint << ' ' << slow_ms[repeats/2];
    if (!fast_ms.empty()) std::cout << ' ' << fast_ms[repeats/2];
    std::cout << '\n';
    if (print_results) {
        for (std::size_t i = 0; i < (std::string(argv[4]) == "all" ? expected.size() : std::min<std::size_t>(expected.size(),12)); ++i)
            std::cout << static_cast<i64>(expected[i]) << ' ';
        std::cout << '\n';
    }
    return 0;
}

// ---------------------------------------------------------------------------
// Dynamic connectivity over an undirected simple graph, processed offline.
//
// The observation stream is fully known in advance.  Each edge (a, b), a < b,
// has zero or more active half-open time intervals [L, R) over event indices:
//   * an add event at index i makes the edge present from i+1 until the next
//     removal event (duplicate adds/removes of absent edges are no-ops, exactly
//     matching the std::set emplace/erase semantics of the reference);
//   * every interval is stored on the segment-tree nodes covering it.
//
// A DFS over the time segment tree maintains a rollback DSU (union by size,
// no path compression): edges of the entered node are unioned, every leaf that
// corresponds to a connectivity query is answered with the current DSU, and all
// unions are undone when leaving the node.  Output order matches the stream.
// Complexity: O((E + Q) log M * alpha) work and O((E + Q) log M + M) memory.
// ---------------------------------------------------------------------------

namespace {

struct Event { int type, a, b; };

struct RollbackDSU {
    VI parent;
    VI sz;
    // Every successful union pushes the child root whose parent was changed.
    VI changes;

    explicit RollbackDSU(int n) : parent(n), sz(n, 1) {
        std::iota(parent.begin(), parent.end(), 0);
    }

    int find(int x) const {
        while (parent[x] != x) x = parent[x];
        return x;
    }

    bool unite(int a, int b) {
        a = find(a);
        b = find(b);
        if (a == b) return false;
        if (sz[a] < sz[b]) std::swap(a, b);
        parent[b] = a;
        sz[a] += sz[b];
        changes.push_back(b);
        return true;
    }

    int snapshot() const { return static_cast<int>(changes.size()); }

    void rollback(int snap) {
        while (static_cast<int>(changes.size()) > snap) {
            const int b = changes.back();
            changes.pop_back();
            const int a = parent[b];
            sz[a] -= sz[b];
            parent[b] = b;
        }
    }
};

} // namespace

auto make_work(int kind, unsigned seed) {
    Input rng(seed);
    const int n = kind ? 420 : 16, count = kind ? 16000 : 120;
    std::vector<Event> events;
    events.reserve(count);
    for (int i = 0; i < count; ++i) {
        int a = rng.take(n), b = (a + 1 + rng.take(kind == 2 ? 30 : 11)) % n;
        if (a > b) std::swap(a, b);
        events.push_back({i % 5 == 0 ? 2 : rng.take(2), a, b});
    }

    return [=](bool /*fast*/) {
        // -- Locate connectivity queries in stream order. ------------------
        VI query_at;                 // event index of each query
        query_at.reserve(count / 4 + 1);
        for (int i = 0; i < count; ++i)
            if (events[i].type == 2) query_at.push_back(i);
        const int q = static_cast<int>(query_at.size());

        // -- Map each undirected edge to a compact id. ---------------------
        std::unordered_map<u64, int> edge_id;
        edge_id.reserve(count * 2 + 1);
        VI edge_a, edge_b;
        edge_a.reserve(count);
        edge_b.reserve(count);
        auto getId = [&](int a, int b) {
            const u64 key = (static_cast<u64>(a) << 32) | static_cast<uint32_t>(b);
            auto it = edge_id.find(key);
            if (it != edge_id.end()) return it->second;
            const int id = static_cast<int>(edge_a.size());
            edge_id.emplace(key, id);
            edge_a.push_back(a);
            edge_b.push_back(b);
            return id;
        };

        // -- Compute active half-open intervals [L, R) per edge. -----------
        // open[id] is the event index making the edge active, or -1.
        VI open;
        open.reserve(count);
        struct Interval { int id, L, R; };
        std::vector<Interval> intervals;
        intervals.reserve(count / 2 + 1);
        for (int i = 0; i < count; ++i) {
            const Event& e = events[i];
            if (e.type == 2) continue;
            const int id = getId(e.a, e.b);
            if (static_cast<int>(open.size()) <= id) open.resize(edge_a.size(), -1);
            if (e.type == 0) {
                if (open[id] == -1) open[id] = i;       // duplicate add: no-op
            } else {
                if (open[id] != -1) {                   // absent remove: no-op
                    intervals.push_back({id, open[id] + 1, i});
                    open[id] = -1;
                }
            }
        }
        for (int id = 0; id < static_cast<int>(edge_a.size()); ++id)
            if (id < static_cast<int>(open.size()) && open[id] != -1)
                intervals.push_back({id, open[id] + 1, count});

        // -- Segment tree over the [0, count) event timeline. --------------
        // Children of node v are 2v+1 and 2v+2; leaves are event indices.
        const int tree_size = 4 * count + 4;
        std::vector<VI> tree(tree_size);
        auto insertInterval = [&](auto&& self, int node, int lo, int hi,
                                  int ql, int qr, int id) -> void {
            if (ql >= qr || ql >= hi || qr <= lo) return;
            if (ql <= lo && hi <= qr) {
                tree[node].push_back(id);
                return;
            }
            const int mid = lo + (hi - lo) / 2;
            self(self, node * 2 + 1, lo, mid, ql, qr, id);
            self(self, node * 2 + 2, mid, hi, ql, qr, id);
        };
        for (const Interval& iv : intervals)
            insertInterval(insertInterval, 0, 0, count, iv.L, iv.R, iv.id);

        // -- DFS with rollback DSU; leaves answer the query at that time. --
        Out out(q, 0);
        RollbackDSU dsu(n);
        auto dfs = [&](auto&& self, int node, int lo, int hi) -> void {
            const int snap = dsu.snapshot();
            for (const int id : tree[node])
                dsu.unite(edge_a[id], edge_b[id]);

            if (hi - lo == 1) {
                if (events[lo].type == 2) {
                    // query_at is sorted; binary-search its position.
                    const int qi = static_cast<int>(
                        std::lower_bound(query_at.begin(), query_at.end(), lo)
                        - query_at.begin());
                    if (qi < q && query_at[qi] == lo)
                        out[qi] = (dsu.find(events[lo].a) == dsu.find(events[lo].b));
                }
            } else {
                const int mid = lo + (hi - lo) / 2;
                self(self, node * 2 + 1, lo, mid);
                self(self, node * 2 + 2, mid, hi);
            }
            dsu.rollback(snap);
        };
        dfs(dfs, 0, 0, count);
        return out;
    };
}

int main(int argc, char** argv) { return bench(argc, argv, make_work); }
