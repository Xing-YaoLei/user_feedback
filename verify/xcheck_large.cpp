// Independent large-input verifier for AI-20261211-N22.
//
// Uses a completely different structure from n22_fast.hpp: one monotone deque
// per reading value, and a linear scan over all values strictly below the
// current one to take the maximum. Cost O(n * distinct), which is fine for the
// band-limited generator (<= 511 distinct) and lets us verify the full 54,000
// point case with an arbitrarily large window without the O(n*width) reference.
#include <algorithm>
#include <cstdio>
#include <deque>
#include <random>
#include <unordered_map>
#include <vector>

#include "n22_fast.hpp"

using VI = std::vector<int>;

static VI per_value_reference(const VI& v, int width) {
    const int n = (int)v.size();
    VI best(n, 1);
    if (n == 0) return best;
    if (width < 1) return best;
    std::vector<int> sorted(v);
    std::sort(sorted.begin(), sorted.end());
    sorted.erase(std::unique(sorted.begin(), sorted.end()), sorted.end());
    const int R = (int)sorted.size();
    auto rank_of = [&](int x) {
        return (int)(std::lower_bound(sorted.begin(), sorted.end(), x) - sorted.begin());
    };
    // deque per rank, positions with strictly decreasing best
    std::vector<std::deque<int>> q((size_t)R);
    for (int i = 0; i < n; ++i) {
        const int r = rank_of(v[i]);
        // drop expired from every lower rank lazily: only fronts matter
        int b = 1;
        for (int k = 0; k < r; ++k) {
            auto& d = q[(size_t)k];
            while (!d.empty() && d.front() < i - width) d.pop_front();
            if (!d.empty()) b = std::max(b, best[d.front()] + 1);
        }
        best[i] = b;
        auto& d = q[(size_t)r];
        while (!d.empty() && d.front() < i - width) d.pop_front();
        while (!d.empty() && best[d.back()] <= b) d.pop_back();
        d.push_back(i);
    }
    return best;
}

int main() {
    std::mt19937_64 g(99887766ULL);
    int failures = 0;
    // 1. Structured large cases: long plateaus + very large windows.
    const int widths[] = {0, 1, 2, 21, 6100, 15500, 54000, 200000};
    for (int trial = 0; trial < 8; ++trial) {
        const int n = 54000;
        const int bands = (trial % 2) ? 511 : 64;
        VI v(n);
        for (int i = 0; i < n; ++i) {
            const int r = (int)(g() % 23);
            v[i] = (r < 8) ? 0 : (int)(g() % bands);
        }
        for (int w : widths) {
            const VI want = per_value_reference(v, w);
            const VI got = n22::rising_chain_lengths(v, w);
            if (want != got) {
                ++failures;
                std::printf("FAIL n=%d bands=%d width=%d\n", n, bands, w);
                for (int i = 0; i < n; ++i)
                    if (want[i] != got[i]) {
                        std::printf("  first diff i=%d v=%d want=%d got=%d\n",
                                    i, v[i], want[i], got[i]);
                        break;
                    }
            }
        }
    }
    // 2. All-equal, strictly monotone, and sawtooth extremes at scale.
    {
        const int n = 54000;
        for (int shape = 0; shape < 4; ++shape) {
            VI v(n);
            for (int i = 0; i < n; ++i) {
                switch (shape) {
                    case 0: v[i] = 5; break;
                    case 1: v[i] = i; break;
                    case 2: v[i] = n - i; break;
                    default: v[i] = (i % 2) ? 0 : 1; break;
                }
            }
            for (int w : widths) {
                if (per_value_reference(v, w) != n22::rising_chain_lengths(v, w)) {
                    ++failures;
                    std::printf("FAIL shape=%d width=%d\n", shape, w);
                }
            }
        }
    }
    // 3. Wider distinct-value ranges where the per-rank scan is still cheap.
    for (int trial = 0; trial < 6; ++trial) {
        const int n = 9000 + trial * 1000;
        const int bands = 700 + trial * 400;
        VI v(n);
        for (int i = 0; i < n; ++i) v[i] = (int)(g() % bands);
        for (int w : {3, 90, 5000, (int)n}) {
            if (per_value_reference(v, w) != n22::rising_chain_lengths(v, w)) {
                ++failures;
                std::printf("FAIL range n=%d bands=%d width=%d\n", n, bands, w);
            }
        }
    }
    std::printf(failures ? "FAILURES %d\n" : "OK\n", failures);
    return failures ? 1 : 0;
}
