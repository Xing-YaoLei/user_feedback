// Performance stress for n22::rising_chain_lengths on inputs outside the
// band-limited generator (many distinct values, huge window, plateaus).
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <random>
#include <vector>

#include "n22_fast.hpp"

static double time_ms(std::vector<int>& v, int width, int reps) {
    using Clock = std::chrono::steady_clock;
    std::vector<double> s;
    for (int i = 0; i < reps; ++i) {
        auto t0 = Clock::now();
        auto r = n22::rising_chain_lengths(v, width);
        auto t1 = Clock::now();
        s.push_back(std::chrono::duration<double, std::milli>(t1 - t0).count());
        if (r.size() != v.size()) std::printf("bad size\n");
    }
    std::sort(s.begin(), s.end());
    return s[reps / 2];
}

int main() {
    std::mt19937_64 g(1234567ULL);
    const int n = 54000;
    struct Case { const char* name; std::vector<int> v; int width; };
    std::vector<Case> cases;
    {   // distinct random permutation -> R = n
        std::vector<int> v(n);
        for (int i = 0; i < n; ++i) v[i] = i;
        std::shuffle(v.begin(), v.end(), g);
        cases.push_back({"distinct-perm width=6100", v, 6100});
        cases.push_back({"distinct-perm width=n", v, n});
    }
    {   // bands 511 + zero plateaus, like the generator
        std::vector<int> v(n);
        for (int i = 0; i < n; ++i) v[i] = (i % 23 < 8) ? 0 : (int)(g() % 511);
        cases.push_back({"bands511+plateau width=15500", v, 15500});
    }
    {   // all equal
        std::vector<int> v(n, 7);
        cases.push_back({"all-equal width=15500", v, 15500});
    }
    {   // sawtooth
        std::vector<int> v(n);
        for (int i = 0; i < n; ++i) v[i] = (i % 1000);
        cases.push_back({"sawtooth1000 width=15500", v, 15500});
    }
    std::printf("n=%d\n", n);
    for (auto& c : cases)
        std::printf("%-32s width=%-6d median=%.3f ms\n",
                    c.name, c.width, time_ms(c.v, c.width, 21));
    return 0;
}
