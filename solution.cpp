#include <algorithm>
#include <array>
#include <cassert>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <deque>
#include <iostream>
#include <limits>
#include <map>
#include <numeric>
#include <queue>
#include <random>
#include <set>
#include <string>
#include <tuple>
#include <unordered_map>
#include <unordered_set>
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
// For every start position i, find the shortest window [i, r] that stays
// inside the same barrier-delimited segment and contains all three observation
// bits (1, 2, 4).  The window is complete exactly at
//
//     r = max(next1[i], next2[i], next4[i]),
//
// where nextB[i] is the nearest position >= i carrying bit B inside i's
// segment.  If any of the three types is missing before the next barrier (or
// the tail), the answer is -1.
//
// A single right-to-left sweep maintains the three nearest positions; a
// barrier (flag < 0) invalidates them all, so no window can ever cross it.
// Total work O(n), extra state O(1) beyond the input and the output vector.
// ---------------------------------------------------------------------------
auto make_work(int kind, unsigned seed) {
    Input rng(seed);
    const int n = kind ? 120000 : 55;
    VI flags(n);
    for (int i = 0; i < n; ++i) {
        int period = kind == 2 ? 5000 : 3500;
        flags[i] = i % period == 0 ? -1 : i % period < 4 ? 4 : 1 << rng.take(2);
    }
    if (!kind) flags[n - 3] = 4;

    return [=](bool /*fast*/) {
        Out out(n, static_cast<u64>(-1));
        // Nearest position at or ahead of the cursor carrying each bit,
        // restricted to the current barrier-delimited segment.
        int next1 = -1, next2 = -1, next4 = -1;
        for (int i = n - 1; i >= 0; --i) {
            const int f = flags[i];
            if (f < 0) {
                // Barrier: nothing to its left may see positions on this side.
                next1 = next2 = next4 = -1;
                continue;
            }
            if (f == 1) next1 = i;
            else if (f == 2) next2 = i;
            else next4 = i;  // f == 4
            if (next1 >= 0 && next2 >= 0 && next4 >= 0) {
                int r = next1;
                if (next2 > r) r = next2;
                if (next4 > r) r = next4;
                out[i] = static_cast<u64>(r - i + 1);
            }
        }
        return out;
    };
}

int main(int argc, char** argv) { return bench(argc, argv, make_work); }
