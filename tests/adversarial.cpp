// Adversarial checks for the offline dynamic-connectivity algorithm used by
// solution.cpp.  The algorithm core below is kept identical to the submission;
// the oracle is an independent per-query BFS over the current edge set.
//
// Scenarios deliberately stress:
//   * duplicate adds and removals of absent edges (must be no-ops);
//   * a removed edge whose endpoints stay connected via an alternative path;
//   * a removal that truly disconnects, answered at that exact event;
//   * re-adding an edge after its removal interval ended;
//   * self-irrelevant query ordering and isolated vertices.
#include <algorithm>
#include <cassert>
#include <cstdint>
#include <iostream>
#include <numeric>
#include <queue>
#include <random>
#include <unordered_map>
#include <vector>

using u32 = uint32_t;
using u64 = uint64_t;

struct Event { int type, a, b; };  // 0 add, 1 remove, 2 query

namespace {

struct RollbackDSU {
    std::vector<int> parent, sz, changes;
    explicit RollbackDSU(int n) : parent(n), sz(n, 1) {
        std::iota(parent.begin(), parent.end(), 0);
    }
    int find(int x) const {
        while (parent[x] != x) x = parent[x];
        return x;
    }
    bool unite(int a, int b) {
        a = find(a); b = find(b);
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
            int b = changes.back(); changes.pop_back();
            int a = parent[b];
            sz[a] -= sz[b];
            parent[b] = b;
        }
    }
};

// Mirror of the submission's work lambda.
std::vector<int> solve(int n, const std::vector<Event>& events) {
    const int count = static_cast<int>(events.size());
    std::vector<int> query_at;
    for (int i = 0; i < count; ++i)
        if (events[i].type == 2) query_at.push_back(i);
    const int q = static_cast<int>(query_at.size());

    std::unordered_map<u64, int> edge_id;
    std::vector<int> edge_a, edge_b;
    auto getId = [&](int a, int b) {
        u64 key = (static_cast<u64>(a) << 32) | static_cast<u32>(b);
        auto it = edge_id.find(key);
        if (it != edge_id.end()) return it->second;
        int id = static_cast<int>(edge_a.size());
        edge_id.emplace(key, id);
        edge_a.push_back(a); edge_b.push_back(b);
        return id;
    };

    std::vector<int> open;
    struct IV { int id, L, R; };
    std::vector<IV> intervals;
    for (int i = 0; i < count; ++i) {
        const Event& e = events[i];
        if (e.type == 2) continue;
        int id = getId(e.a, e.b);
        if (static_cast<int>(open.size()) <= id) open.resize(edge_a.size(), -1);
        if (e.type == 0) {
            if (open[id] == -1) open[id] = i;
        } else if (open[id] != -1) {
            intervals.push_back({id, open[id] + 1, i});
            open[id] = -1;
        }
    }
    for (int id = 0; id < static_cast<int>(edge_a.size()); ++id)
        if (id < static_cast<int>(open.size()) && open[id] != -1)
            intervals.push_back({id, open[id] + 1, count});

    std::vector<std::vector<int>> tree(4 * count + 4);
    auto insert = [&](auto&& self, int node, int lo, int hi,
                      int ql, int qr, int id) -> void {
        if (ql >= qr || ql >= hi || qr <= lo) return;
        if (ql <= lo && hi <= qr) { tree[node].push_back(id); return; }
        int mid = lo + (hi - lo) / 2;
        self(self, node * 2 + 1, lo, mid, ql, qr, id);
        self(self, node * 2 + 2, mid, hi, ql, qr, id);
    };
    for (const IV& iv : intervals)
        insert(insert, 0, 0, count, iv.L, iv.R, iv.id);

    std::vector<int> out(q, 0);
    RollbackDSU dsu(n);
    auto dfs = [&](auto&& self, int node, int lo, int hi) -> void {
        int snap = dsu.snapshot();
        for (int id : tree[node]) dsu.unite(edge_a[id], edge_b[id]);
        if (hi - lo == 1) {
            if (events[lo].type == 2) {
                int qi = static_cast<int>(
                    std::lower_bound(query_at.begin(), query_at.end(), lo)
                    - query_at.begin());
                if (qi < q && query_at[qi] == lo)
                    out[qi] = dsu.find(events[lo].a) == dsu.find(events[lo].b);
            }
        } else {
            int mid = lo + (hi - lo) / 2;
            self(self, node * 2 + 1, lo, mid);
            self(self, node * 2 + 2, mid, hi);
        }
        dsu.rollback(snap);
    };
    dfs(dfs, 0, 0, count);
    return out;
}

// Independent oracle: maintain the edge set exactly like std::set semantics
// and run BFS for every connectivity query.
std::vector<int> oracle(int n, const std::vector<Event>& events) {
    std::vector<std::vector<bool>> present(n, std::vector<bool>(n, false));
    std::vector<int> answers;
    for (const Event& e : events) {
        if (e.type == 0) {
            present[e.a][e.b] = present[e.b][e.a] = true;
        } else if (e.type == 1) {
            present[e.a][e.b] = present[e.b][e.a] = false;
        } else {
            std::vector<int> seen(n, 0);
            std::queue<int> q;
            q.push(e.a); seen[e.a] = 1;
            while (!q.empty()) {
                int x = q.front(); q.pop();
                for (int y = 0; y < n; ++y)
                    if (present[x][y] && !seen[y]) { seen[y] = 1; q.push(y); }
            }
            answers.push_back(seen[e.b]);
        }
    }
    return answers;
}

void check(const char* name, int n, const std::vector<Event>& ev) {
    auto got = solve(n, ev);
    auto want = oracle(n, ev);
    assert(got == want);
    std::cout << "  [ok] " << name << " (" << got.size() << " queries: ";
    for (int v : got) std::cout << v;
    std::cout << ")\n";
}

}  // namespace

int main() {
    // 1. Empty graph: everything disconnected; duplicate adds/removes no-ops.
    check("empty graph, duplicate add/remove", 4, {
        {2, 0, 1}, {0, 0, 1}, {0, 0, 1}, {2, 0, 1},
        {1, 0, 1}, {1, 0, 1}, {2, 0, 1},
    });

    // 2. Triangle 0-1-2: removing edge 0-1 leaves path 0-2-1 (alternative
    //    path stays true), then removing 0-2 disconnects at that exact query.
    check("triangle: alternative path then true disconnect", 4, {
        {0, 0, 1}, {0, 1, 2}, {0, 0, 2},
        {2, 0, 1},            // 1: connected directly
        {1, 0, 1},
        {2, 0, 1},            // 1: alternative path 0-2-1
        {1, 0, 2},
        {2, 0, 1},            // 0: now disconnected
        {2, 2, 3},            // 0: vertex 3 always isolated
    });

    // 3. Re-add after a closed interval.
    check("remove then re-add same edge", 3, {
        {0, 0, 1}, {2, 0, 1}, {1, 0, 1}, {2, 0, 1},
        {0, 0, 1}, {2, 0, 1},
    });

    // 4. Two separate components joined by a bridge, bridge removed, rejoined.
    check("bridge components", 6, {
        {0, 0, 1}, {0, 1, 2}, {0, 3, 4}, {0, 4, 5},
        {2, 2, 5},            // 0
        {0, 2, 3},
        {2, 2, 5},            // 1 via bridge
        {1, 2, 3},
        {2, 2, 5},            // 0 immediately reflected
        {0, 2, 3},
        {2, 0, 5},            // 1 again
    });

    // 5. Removal of an edge that was never present must not touch a parallel
    //    history of the same pair added later.
    check("remove absent before add", 3, {
        {1, 0, 2}, {2, 0, 2}, {0, 0, 2}, {2, 0, 2},
        {1, 0, 2}, {1, 0, 2}, {2, 0, 2},
    });

    // 6. Randomized stress against the BFS oracle.
    std::mt19937 rng(20261212);
    for (int trial = 0; trial < 200; ++trial) {
        int n = 1 + rng() % 12;
        int m = 20 + rng() % 200;
        std::vector<Event> ev;
        ev.reserve(m);
        for (int i = 0; i < m; ++i) {
            int a = rng() % n, b = rng() % n;
            if (a > b) std::swap(a, b);
            int type;
            if (a == b || rng() % 3 == 0) type = 2;
            else type = rng() % 2;
            ev.push_back({type, a, b});
        }
        check(("random trial " + std::to_string(trial)).c_str(), n, ev);
    }
    std::cout << "all adversarial checks passed\n";
    return 0;
}
