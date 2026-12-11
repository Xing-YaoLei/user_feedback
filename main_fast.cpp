// Optimized driver for AI-20261211-N30 ("全是负相似度时空白参考能赢").
//
// Identical deterministic generator, command line and bench() output contract
// as the reference N30.cpp.  The dense O(m^2*w) inner-product loop is replaced
// by n30::build_index + n30::solve (see n30_fast.hpp): hot dimensions use
// transposed contiguous columns, long-tail dimensions use a CSR inverted
// index, and every query accumulates scores only over shared nonzeros.
//
// Timing follows the same rule as the reference: the matrices are already
// resident when the clock starts; the timed region includes index preparation
// and result assembly, and the reported number is the median of the repeats.
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <random>
#include <string>
#include <vector>

#include "n30_fast.hpp"

using i64 = std::int64_t;
using u64 = std::uint64_t;
using VI = std::vector<int>;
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
    const bool print_results = argc > 4 &&
        (std::string(argv[4]) == "values" || std::string(argv[4]) == "all");
    const auto work = test(variant, seed);
    using Clock = std::chrono::steady_clock;
    std::vector<double> fast_ms;
    Out expected;
    for (int i = 0; i < repeats; ++i) {
        const auto start = Clock::now();
        auto result = work(false);
        const auto stop = Clock::now();
        fast_ms.push_back(
            std::chrono::duration<double, std::milli>(stop - start).count());
        if (i == 0) expected = std::move(result);
        else if (result != expected) return 41;
    }
    std::sort(fast_ms.begin(), fast_ms.end());
    u64 fingerprint = 0x1f123bb5ULL;
    for (const auto value : expected) {
        fingerprint ^= value + 0x9e3779b97f4a7c15ULL +
                       (fingerprint << 6) + (fingerprint >> 2);
    }
    std::cout << expected.size() << ' ' << fingerprint << ' '
              << fast_ms[repeats / 2] << '\n';
    if (print_results) {
        for (std::size_t i = 0;
             i < (std::string(argv[4]) == "all"
                      ? expected.size()
                      : std::min<std::size_t>(expected.size(), 12));
             ++i)
            std::cout << static_cast<i64>(expected[i]) << ' ';
        std::cout << '\n';
    }
    return 0;
}

auto make_work(int kind, unsigned seed) {
    Input rng(seed);
    const int m = kind ? 340 : 14, w = kind ? 2600 : 52;
    std::vector<VI> reference(m, VI(w)), query(m, VI(w));
    for (int i = 0; i < m; ++i)
        for (int j = 0; j < w; ++j) {
            if (rng.take(kind == 2 ? 75 : 100) == 0 || j % 199 == 0)
                reference[i][j] = rng.take(101) - 50;
            if (rng.take(89) == 0 || j % 199 == 0)
                query[i][j] = rng.take(95) - 47;
        }

    return [=](bool /*fast*/) {
        // Everything inside this lambda is inside the timed region, matching
        // the reference: index preparation, all m searches, result assembly.
        n30::SparseIndex idx = n30::build_index(reference, query);
        return n30::solve(idx);
    };
}

int main(int argc, char** argv) { return bench(argc, argv, make_work); }
