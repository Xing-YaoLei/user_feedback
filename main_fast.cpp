// Optimized implementation of AI-20261211-N28 ("两个候选位置报了相同传播代价").
//
// Same deterministic generator, same bench harness and the same output contract
// as the reference N28.cpp.  The only change: the per-point scan over all
// stations (O(n^2)) is replaced by a single linear lower-envelope pass over the
// valid stations (see n28_fast.hpp), giving O(n) per axis with exact integer
// tie-breaking (smaller station index wins).
#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <limits>
#include <random>
#include <string>
#include <vector>

#include "n28_fast.hpp"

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
    std::vector<double> fast_ms;
    Out expected;
    for (int i = 0; i < repeats; ++i) {
        const auto start = Clock::now();
        auto result = work(false);
        const auto stop = Clock::now();
        fast_ms.push_back(std::chrono::duration<double, std::milli>(stop - start).count());
        if (i == 0) expected = std::move(result);
        else if (result != expected) return 41;
    }
    std::sort(fast_ms.begin(), fast_ms.end());
    u64 fingerprint = 0x1f123bb5ULL;
    for (const auto value : expected) {
        fingerprint ^= value + 0x9e3779b97f4a7c15ULL + (fingerprint << 6) + (fingerprint >> 2);
    }
    std::cout << expected.size() << ' ' << fingerprint << ' ' << fast_ms[repeats / 2];
    std::cout << '\n';
    if (print_results) {
        for (std::size_t i = 0; i < (std::string(argv[4]) == "all" ? expected.size() : std::min<std::size_t>(expected.size(), 12)); ++i)
            std::cout << static_cast<i64>(expected[i]) << ' ';
        std::cout << '\n';
    }
    return 0;
}

auto make_work(int kind, unsigned seed) {
    Input rng(seed);
    const int n = kind ? 15500 : 48;
    VL costs(n);
    VI valid(n);
    for (int i = 0; i < n; ++i) {
        costs[i] = rng.take(24000) - 8000;
        valid[i] = i % 177 != 0 && rng.take(kind == 2 ? 6 : 4) == 0;
    }
    valid[0] = 1;
    return [=](bool /*fast*/) {
        (void)0;
        return n28::solve(costs, valid);
    };
}

int main(int argc, char** argv) { return bench(argc, argv, make_work); }
