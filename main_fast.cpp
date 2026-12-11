// Optimized runner for AI-20261211-N22.
//
// Keeps the reference harness from N22.cpp unchanged (same generator, same
// fingerprint, same timing protocol: inputs already resident in memory, timing
// covers preparation + result assembly, median over repeats) and swaps only the
// O(n*width) scan for the O(n log R) routine in n22_fast.hpp.
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <random>
#include <string>
#include <vector>

#include "n22_fast.hpp"

using i64 = int64_t;
using u64 = uint64_t;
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

auto make_work(int kind,unsigned seed){
    Input rng(seed);
    const int n=kind?54000:70,width=kind?(kind==2?15500:6100):21,bands=511;
    VI values(n);
    for(int i=0;i<n;++i)values[i]=i%23<8?0:rng.take(bands);
    return [=](bool fast){
        (void)fast;  // signature kept identical to the reference work lambda
        const VI best = n22::rising_chain_lengths(values, width);
        return Out(best.begin(), best.end());
    };
}

int main(int argc,char** argv){return bench(argc,argv,make_work);}
