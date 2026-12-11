// Adversarial cross-check: naive O(n*width) DP written directly from the prompt
// vs n22::rising_chain_lengths, on randomized sizes, widths and value ranges.
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <random>
#include <vector>

#include "n22_fast.hpp"

using VI = std::vector<int>;

static VI naive(const VI& v, int width) {
    const int n = (int)v.size();
    VI best(n, 1);
    for (int i = 0; i < n; ++i) {
        const int low = std::max(0, i - width);
        int b = 1;
        for (int j = low; j < i; ++j)
            if (v[j] < v[i]) b = std::max(b, best[j] + 1);
        best[i] = b;
    }
    return best;
}

int main() {
    std::mt19937_64 g(20261212ULL);
    long long cases = 0;
    for (int trial = 0; trial < 4000; ++trial) {
        const int n = (int)(g() % 120);
        int width;
        switch (trial % 6) {
            case 0: width = 0; break;
            case 1: width = 1; break;
            case 2: width = n + 5; break;
            case 3: width = (int)(g() % 3); break;
            case 4: width = (int)(g() % (n + 2)); break;
            default: width = (int)(g() % 400); break;
        }
        const int span = (int)(g() % 30) + 1;
        const int base = (int)(g() % 2001) - 1000;
        VI v(n);
        for (int i = 0; i < n; ++i) {
            v[i] = base + (int)(g() % span);
            if (trial % 3 == 0 && i % 4 == 0) v[i] = 0;
            if (trial % 5 == 0 && i % 7 == 0) v[i] = -12345;
        }
        const VI want = naive(v, width);
        const VI got = n22::rising_chain_lengths(v, width);
        ++cases;
        if (want != got) {
            std::printf("MISMATCH trial=%d n=%d width=%d\n", trial, n, width);
            for (int i = 0; i < n; ++i)
                if (want[i] != got[i])
                    std::printf("  i=%d v=%d want=%d got=%d\n", i, v[i], want[i], got[i]);
            return 1;
        }
    }
    // Large inputs against the naive DP, including a huge window.
    for (int trial = 0; trial < 12; ++trial) {
        const int n = 3000 + (int)(g() % 5000);
        const int width = (trial % 2) ? n : (int)(g() % 700);
        const int span = (trial % 3 == 0) ? 3 : 400;
        VI v(n);
        for (int i = 0; i < n; ++i) {
            v[i] = (int)(g() % span);
            if (i % 23 < 8) v[i] = 0;
        }
        if (naive(v, width) != n22::rising_chain_lengths(v, width)) {
            std::printf("LARGE MISMATCH trial=%d n=%d width=%d\n", trial, n, width);
            return 1;
        }
        ++cases;
    }
    std::printf("OK %lld cases\n", cases);
    return 0;
}
