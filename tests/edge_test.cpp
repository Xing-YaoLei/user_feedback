// Boundary / correctness probes for N26 solution kernel.
// Compiled together with solution.cpp built with -DN26_SOLUTION_NO_MAIN:
//   clang++ -std=c++17 -O2 -DN26_SOLUTION_NO_MAIN \
//       -o edge_test solution.cpp tests/edge_test.cpp
// The kernel under test is compared point-by-point against the original
// O(n^3) reference triple loop on hand-built and deterministic random graphs.
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <string>
#include <vector>

using u64 = std::uint64_t;
using Out = std::vector<u64>;

// Defined in solution.cpp (same type spellings: Out == std::vector<uint64_t>).
Out count_triangle_counts_matrix(const std::vector<std::vector<char>>& edges);

static Out naive_counts(const std::vector<std::vector<char>>& e) {
    const int n = static_cast<int>(e.size());
    Out out(static_cast<std::size_t>(n), 0);
    for (int i = 0; i < n; ++i)
        for (int j = i + 1; j < n; ++j)
            if (e[i][j])
                for (int k = j + 1; k < n; ++k)
                    if (e[i][k] && e[j][k]) {
                        ++out[i];
                        ++out[j];
                        ++out[k];
                    }
    return out;
}

static int g_failures = 0;
static int g_checks = 0;

static void check_graph(const std::string& name,
                       const std::vector<std::vector<char>>& e) {
    ++g_checks;
    Out got = count_triangle_counts_matrix(e);
    Out want = naive_counts(e);
    bool ok = (got.size() == want.size() && got == want);
    std::cout << (ok ? "PASS " : "FAIL ") << name
              << " (n=" << e.size() << ")\n";
    if (!ok) {
        ++g_failures;
        std::cout << "  got :";
        for (u64 x : got) std::cout << ' ' << x;
        std::cout << "\n  want:";
        for (u64 x : want) std::cout << ' ' << x;
        std::cout << '\n';
    }
}

static std::vector<std::vector<char>> empty_graph(int n) {
    return std::vector<std::vector<char>>(n, std::vector<char>(n, 0));
}

static void add_edge(std::vector<std::vector<char>>& e, int a, int b) {
    e[a][b] = e[b][a] = 1;
}

int main() {
    // 1. Empty vertex set.
    check_graph("empty-n0", empty_graph(0));

    // 2. Single vertex / single edge: no triangle possible.
    check_graph("single-n1", empty_graph(1));
    {
        auto e = empty_graph(2);
        add_edge(e, 0, 1);
        check_graph("one-edge-n2", e);
    }
    check_graph("empty-n8", empty_graph(8));

    // 3. One triangle: each of the three labels participates once.
    {
        auto e = empty_graph(3);
        add_edge(e, 0, 1); add_edge(e, 1, 2); add_edge(e, 0, 2);
        check_graph("single-triangle", e);
    }

    // 4. Complete K5: every vertex is in C(4,2)=6 triangles.
    {
        int n = 5;
        auto e = empty_graph(n);
        for (int i = 0; i < n; ++i)
            for (int j = i + 1; j < n; ++j) add_edge(e, i, j);
        check_graph("complete-K5", e);
    }

    // 5. K4 plus an isolated vertex.
    {
        int n = 5;
        auto e = empty_graph(n);
        for (int i = 0; i < 4; ++i)
            for (int j = i + 1; j < 4; ++j) add_edge(e, i, j);
        check_graph("K4-plus-isolated", e);
    }

    // 6. Star K1,10: zero triangles despite the hot centre.
    {
        int n = 11;
        auto e = empty_graph(n);
        for (int leaf = 1; leaf < n; ++leaf) add_edge(e, 0, leaf);
        check_graph("star-K1-10", e);
    }

    // 7. Two disjoint triangles joined by a bridge (bridge creates no triangle).
    {
        int n = 6;
        auto e = empty_graph(n);
        add_edge(e, 0, 1); add_edge(e, 1, 2); add_edge(e, 0, 2);
        add_edge(e, 3, 4); add_edge(e, 4, 5); add_edge(e, 3, 5);
        add_edge(e, 2, 3);
        check_graph("two-triangles-bridge", e);
    }

    // 8. Diamond K4 minus one edge: two triangles sharing edge (1,2).
    {
        int n = 4;
        auto e = empty_graph(n);
        add_edge(e, 0, 1); add_edge(e, 0, 2);
        add_edge(e, 1, 2); add_edge(e, 1, 3); add_edge(e, 2, 3);
        check_graph("diamond-K4-minus-edge", e);
    }

    // 9. Hot/cold skew mini-case: 3 hot labels fully interconnected and
    //    connected to 20 low labels; low labels have a sparse deterministic
    //    ring-like pattern. Mirrors the official graph's skew structure.
    {
        const int hot = 3, cold = 20, n = hot + cold;
        auto e = empty_graph(n);
        for (int i = 0; i < hot; ++i)
            for (int j = i + 1; j < hot; ++j) add_edge(e, i, j);
        for (int h = 0; h < hot; ++h)
            for (int c = hot; c < n; ++c) add_edge(e, h, c);
        for (int c = hot; c < n; ++c) {
            add_edge(e, c, hot + ((c - hot + 1) % cold));
            if ((c - hot) % 3 == 0) add_edge(e, c, hot + ((c - hot + 5) % cold));
        }
        check_graph("hot-cold-skew-mini", e);
    }

    // 10. Deterministic pseudo-random graphs at several sizes/densities.
    {
        unsigned state = 0x12345678u;
        auto lcg = [&]() {
            state = state * 1103515245u + 12345u;
            return (state >> 16) & 0x7fff;
        };
        const int sizes[] = {6, 17, 33, 64, 100};
        const int dens[] = {3, 20, 50};  // edge probability ~ dens/100
        for (int n : sizes) {
            for (int d : dens) {
                auto e = empty_graph(n);
                for (int i = 0; i < n; ++i)
                    for (int j = i + 1; j < n; ++j)
                        if (lcg() % 100 < d) add_edge(e, i, j);
                check_graph("random-n" + std::to_string(n) + "-p" + std::to_string(d), e);
            }
        }
    }

    // 11. Complete graph at a word-boundary size (n=64 and n=65) to exercise
    //     the last 64-bit word handling with dense bitsets.
    for (int n : {63, 64, 65, 127, 128, 129}) {
        auto e = empty_graph(n);
        for (int i = 0; i < n; ++i)
            for (int j = i + 1; j < n; ++j) add_edge(e, i, j);
        check_graph("complete-boundary-n" + std::to_string(n), e);
    }

    std::cout << "\nedge checks: " << g_checks - g_failures << '/' << g_checks
              << " passed\n";
    if (g_failures == 0) std::cout << "ALL EDGE CASES PASS\n";
    return g_failures == 0 ? 0 : 1;
}
