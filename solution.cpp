// AI-20261211-N26 热门标签的三方共现算了两遍
// 优化解：2200 个标签的无向共现图中，逐标签输出其参加的不同三角组数。
//
// 与随题基准 N26.cpp 保持完全相同的确定性输入生成（mt19937 + 同一取模规则）、
// 相同的 bench 计时/校验/指纹框架与命令行约定；仅把 O(n^3) 的三重循环
// （对每条边 (i,j) 逐个 k 检查两个 char）换成 64 位位图相交计数。
//
// 计数原理（对任意无向简单图都成立）：对顶点 v，令
//     S(v) = Σ_{u ∈ N(v)} |N(v) ∩ N(u)|
// 其中 |N(v)∩N(u)| 是边 (v,u) 所在的三角组数（位图 AND + popcount 一次算
// 64 个候选点）。每个包含 v 的三角组 {v,a,b} 恰好通过边 (v,a) 与 (v,b)
// 在 S(v) 中贡献 2，因此 out[v] = S(v) / 2，即 v 参加的不同三角组数。
// 该式天然保证每个三角组对其三个标签各计一次，不会因热标签度数高而重复。
//
// 单线程、无并发；计数用 u64（题面最大单点计数约 3.4e5，远小于 2^64）。
// 定义 N26_SOLUTION_NO_MAIN 时只暴露 count_triangle_counts_matrix 供边界测试链接。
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

// ---------------------------------------------------------------------------
// 核心计数：输入为无向 0/1 邻接矩阵 edges[n][n]（对称、无自环）。
// 返回 out[v] = 顶点 v 参加的不同三角组数量。
// 对任意 n>=0 的图都成立（不仅限于题面生成器）。
// ---------------------------------------------------------------------------
Out count_triangle_counts_matrix(const std::vector<std::vector<char>>& edges) {
    const int n = static_cast<int>(edges.size());
    Out out(static_cast<std::size_t>(n), 0);
    if (n <= 0) return out;

    const int W = (n + 63) >> 6;
    // 准备：把对称邻接矩阵压成每行 W 个 u64 的全邻接位图（计入计时）。
    // 位图总大小 n*W*8 <= 2200*35*8 = 616 KB，可驻留缓存。
    std::vector<u64> adj(static_cast<std::size_t>(n) * static_cast<std::size_t>(W), 0);
    for (int i = 0; i < n; ++i) {
        u64* rowI = adj.data() + static_cast<std::size_t>(i) * W;
        const std::vector<char>& e = edges[i];
        for (int j = i + 1; j < n; ++j) {
            if (e[j]) {
                rowI[j >> 6] |= (1ULL << (j & 63));
                u64* rowJ = adj.data() + static_cast<std::size_t>(j) * W;
                rowJ[i >> 6] |= (1ULL << (i & 63));
            }
        }
    }

    // 计数：对每个 v 遍历其全部邻居 u，用位图 AND+popcount 求公共邻居数。
    for (int v = 0; v < n; ++v) {
        const u64* rowV = adj.data() + static_cast<std::size_t>(v) * W;
        u64 sum = 0;
        for (int w = 0; w < W; ++w) {
            u64 bits = rowV[w];
            while (bits) {
                const int u = (w << 6) + __builtin_ctzll(bits);
                bits &= bits - 1;
                const u64* rowU = adj.data() + static_cast<std::size_t>(u) * W;
                u64 common = 0;
                for (int q = 0; q < W; ++q)
                    common += static_cast<u64>(__builtin_popcountll(rowV[q] & rowU[q]));
                sum += common;
            }
        }
        // 每个含 v 的三角在 sum 中恰好被两条关联边各计一次。
        out[v] = sum / 2;
    }
    return out;
}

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
    const int n=kind?2200:28;
    std::vector<std::vector<char>> edges(n,std::vector<char>(n));
    for(int i=0;i<n;++i)for(int j=i+1;j<n;++j)
        if(rng.take(kind==2?11:7)==0||(i<22&&j%13!=0))edges[i][j]=edges[j][i]=1;
    // 输入图在此刻已驻留内存；计时从 work() 调用开始，包含位图准备、
    // 三角计数与 Out 结果组装（与题面独立计时约定一致）。
    return [=](bool){
        return count_triangle_counts_matrix(edges);
    };
}

#ifndef N26_SOLUTION_NO_MAIN
int main(int argc,char** argv){return bench(argc,argv,make_work);}
#endif
