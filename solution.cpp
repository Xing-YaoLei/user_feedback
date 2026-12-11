// AI-20261211-N08 跨过无符号字长后的采样状态
//
// 回放器：对 3200 组 (a, b, x0, count) 计算线性同余迭代
//     x <- a*x + b   (按无符号 64 位回绕，即模 2^64)
// 在跨过 count 步后的状态。
//
// 基线 N08.cpp 对每组做 count 次朴素迭代（单组最多近 3.6 万次）。
// 本实现把一步迭代看成仿射变换  x -> A*x + B (mod 2^64)，
// 用仿射变换的复合做二进制快速幂：count 步等价于该变换的 count 次复合，
// 只需 O(log2(count)) 次 64 位乘法。
//
// 所有运算均为 uint64_t 自然回绕（C++ 对无符号整数回绕有良定义），
// 因此：
//   - count == 0 时快速幂返回恒等变换，结果就是初值 x；
//   - a == 0 时变换复合自动退化（第二步起状态恒为 b），逐位一致；
//   - 状态 / 乘数 / 增量越过有符号 64 位范围时，按无符号位模式运算，
//     与朴素实现逐位相同（朴素实现本身也全部是 uint64_t 运算）。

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

// 仿射变换 T(x) = mul*x + add (mod 2^64)。
struct Affine {
    u64 mul;
    u64 add;
};

// 复合两个仿射变换：先做 p 再做 q，即 q(p(x))。
//   q(p(x)) = q.mul*(p.mul*x + p.add) + q.add
//           = (q.mul*p.mul)*x + (q.mul*p.add + q.add)   (mod 2^64)
// 全部使用无符号乘法与加法，按 2^64 自然回绕。
static inline Affine compose(const Affine& q, const Affine& p) {
    return {q.mul * p.mul, q.mul * p.add + q.add};
}

// 计算 T(x) = a*x + b 复合 count 次后的变换，再施加到初值 x0：
//   x_count = a^count * x0 + b * (1 + a + ... + a^(count-1))   (mod 2^64)
// 二进制快速幂，最多约 16 次复合（count < 36000 < 2^16）。
static inline u64 lcg_jump(u64 a, u64 b, u64 x0, int count) {
    Affine power{a, b};   // 当前二进制位对应的变换 T^(2^k)
    Affine total{1, 0};   // 已累计的变换，初值为恒等变换
    int n = count;
    while (n > 0) {
        if (n & 1) total = compose(power, total);
        n >>= 1;
        if (n > 0) power = compose(power, power);
    }
    return total.mul * x0 + total.add;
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
            std::cout << expected[i] << ' ';
        std::cout << '\n';
    }
    return 0;
}
auto make_work(int kind,unsigned seed){
    Input rng(seed);
    const int n=kind?3200:40;
    struct Jump{u64 a,b,x;int count;};
    std::vector<Jump> in;
    for(int i=0;i<n;++i)in.push_back({(u64(rng.g())<<32)|rng.g(),rng.g(),(u64(rng.g())<<32)|rng.g(),rng.take(kind?36000:50)});
    if(kind==2)for(int i=0;i<n;i+=3)in[i].a=0;
    return [=](bool fast){
        Out out;
        out.reserve(in.size());
        for(auto [a,b,x,count]:in){
            // 仿射快速幂跨 count 步，替代基线的 count 次朴素迭代；
            // 运算全部在 uint64_t 回绕语义下完成，结果逐位一致。
            out.push_back(lcg_jump(a,b,x,count));
        }
        return out;
    };
}

int main(int argc,char** argv){return bench(argc,argv,make_work);}
