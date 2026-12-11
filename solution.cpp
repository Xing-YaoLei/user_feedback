// Optimized solution for AI-20261211-N12.
//
// The baseline computes the XOR convolution
//     c[k] = sum_{i xor j == k} a[i] * b[j]
// with an O(n^2) nested loop (n = 8192 -> 67,108,864 multiplications).
//
// The XOR convolution is computed exactly in O(n log n) with the
// Fast Walsh-Hadamard Transform (FWHT). Every operation is integer
// arithmetic: positive and negative contributions cancel exactly,
// zero-weight entries naturally contribute nothing, and the final
// division by n is exact (FWHT inverse spectrum is always divisible
// by n). All intermediate values fit in signed 64-bit:
//   * |FWHT(a)[k]|, |FWHT(b)[k]| <= n * 50            = 409,600
//   * spectrum product magnitude   <= 409,600^2        ~ 1.68e11
//   * inverse-transform intermediates <= n * 1.68e11   ~ 1.37e15
// which is far below int64 range (~9.22e18).
//
// The CLI, input generation, result type (vector<uint64_t>) and the
// fingerprint/benchmark harness are kept identical to N12.cpp so the
// two binaries produce byte-comparable output.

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

// Defining N12_DISABLE_NEON forces the portable scalar path (test hook
// for the non-NEON fallback); on this arm64 machine NEON is used by default.
#if defined(__aarch64__) && defined(__ARM_NEON) && !defined(N12_DISABLE_NEON)
#include <arm_neon.h>
#define N12_HAVE_NEON 1
#else
#define N12_HAVE_NEON 0
#endif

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

// In-place Fast Walsh-Hadamard Transform for XOR convolution.
// n must be a power of two. Self-inverse up to a factor of n.
static void fwht(i64* f, int n) {
    for (int len = 1; len < n; len <<= 1) {
        const int step = len << 1;
#if N12_HAVE_NEON
        if (len >= 2) {
            // Contiguous runs of `len` indices allow 2-lane int64
            // vector butterflies (u+v, u-v) with NEON.
            for (int i = 0; i < n; i += step) {
                i64* p = f + i;
                i64* q = f + i + len;
                int j = 0;
                for (; j + 2 <= len; j += 2) {
                    const int64x2_t u = vld1q_s64(p + j);
                    const int64x2_t v = vld1q_s64(q + j);
                    vst1q_s64(p + j, vaddq_s64(u, v));
                    vst1q_s64(q + j, vsubq_s64(u, v));
                }
                for (; j < len; ++j) {
                    const i64 u = p[j];
                    const i64 v = q[j];
                    p[j] = u + v;
                    q[j] = u - v;
                }
            }
        } else {
            // len == 1: butterflies touch adjacent pairs.
            for (int i = 0; i < n; i += 2) {
                const i64 u = f[i];
                const i64 v = f[i + 1];
                f[i] = u + v;
                f[i + 1] = u - v;
            }
        }
#else
        for (int i = 0; i < n; i += step) {
            for (int j = 0; j < len; ++j) {
                const i64 u = f[i + j];
                const i64 v = f[i + len + j];
                f[i + j] = u + v;
                f[i + len + j] = u - v;
            }
        }
#endif
    }
}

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

auto make_work(int kind, unsigned seed) {
    Input rng(seed);
    const int n = kind ? 8192 : 32;
    VL a(n), b(n);
    for (int i = 0; i < n; ++i) {
        a[i] = rng.take(101) - 50;
        b[i] = rng.take(101) - 50;
        if (kind == 2 && i % 5 == 0) a[i] = 0;
    }
    // Inputs already resident in memory when the timed region starts;
    // preparation (working copies) and result assembly are included.
    return [=](bool fast) {
        (void)fast;
        VL fa = a;
        VL fb = b;
        fwht(fa.data(), n);
        fwht(fb.data(), n);
        // Pointwise product of the two spectra: convolution theorem
        // for the XOR group.
        for (int k = 0; k < n; ++k) fa[k] *= fb[k];
        // Inverse transform: same butterfly structure, then divide by n.
        fwht(fa.data(), n);
        Out result(n);
        for (int k = 0; k < n; ++k)
            result[k] = static_cast<u64>(fa[k] / n);
        return result;
    };
}

int main(int argc, char** argv) { return bench(argc, argv, make_work); }
