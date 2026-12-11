// AI-20261211-N02 路径经过的公共祖先只算一次
// 解法:根到点异或前缀 + 倍增 LCA。
//   path_xor(a,b) = pxor[a] ^ pxor[b] ^ tag[lca(a,b)]
// pxor[v] 为根到 v(含)的标签异或;LCA 的标签在前缀异或中抵消两次,补回一次。
// 生成器、计时框架与随题基准 N02.cpp 完全一致;work(false) 为朴素基线,
// work(true) 为快速路径,建树准备(前缀与倍增表)计入快速路径用时。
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
    for (int i = 0; i < repeats; ++i) {
        const auto start = Clock::now();
        auto result = work(true);
        const auto stop = Clock::now();
        fast_ms.push_back(std::chrono::duration<double, std::milli>(stop-start).count());
        if (result != expected) return 42;  // 快速路径必须与基线逐值一致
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
    const int n=kind?46000:35,q=kind?48000:130;
    VI parent(n),depth(n),tag(n);
    for(int i=1;i<n;++i){
        parent[i]=std::max(0,i-1-rng.take(kind==2?4:3));
        depth[i]=depth[parent[i]]+1;
        tag[i]=static_cast<int>(rng.g() & 0x7fffffff);
    }
    tag[0]=17;
    std::vector<std::pair<int,int>> pairs;
    while(pairs.size()<static_cast<unsigned>(q))pairs.emplace_back(rng.take(n),rng.take(n));
    return [=](bool fast){
        if(!fast){
            // 朴素基线:逐点向上爬,深链时 O(深度) 每查询。
            Out out;
            for(auto [a,b]:pairs){
                int value=0;
                while(depth[a]>depth[b]){value^=tag[a];a=parent[a];}
                while(depth[b]>depth[a]){value^=tag[b];b=parent[b];}
                while(a!=b){value^=tag[a]^tag[b];a=parent[a];b=parent[b];}
                out.push_back(value^tag[a]);
            }
            return out;
        }
        // 快速路径:前缀异或 + 倍增 LCA。parent[i]<i,按下标序即拓扑序。
        const int n=static_cast<int>(tag.size());
        int LOG=1;
        while((1<<LOG)<n)++LOG;
        std::vector<int> pxor(n);
        std::vector<int> up(static_cast<std::size_t>(LOG)*n);
        pxor[0]=tag[0];
        up[0]=0;
        for(int i=1;i<n;++i){
            const int p=parent[i];
            pxor[i]=pxor[p]^tag[i];
            up[i]=p;
        }
        for(int k=1;k<LOG;++k)
            for(int v=0;v<n;++v)
                up[static_cast<std::size_t>(k)*n+v]=up[static_cast<std::size_t>(k-1)*n+up[static_cast<std::size_t>(k-1)*n+v]];
        auto lca=[&](int a,int b){
            if(depth[a]<depth[b])std::swap(a,b);
            int diff=depth[a]-depth[b];
            for(int k=0;diff;++k,diff>>=1)
                if(diff&1)a=up[static_cast<std::size_t>(k)*n+a];
            if(a==b)return a;
            for(int k=LOG-1;k>=0;--k){
                const int ua=up[static_cast<std::size_t>(k)*n+a];
                const int ub=up[static_cast<std::size_t>(k)*n+b];
                if(ua!=ub){a=ua;b=ub;}
            }
            return up[a];
        };
        Out out;
        out.reserve(pairs.size());
        for(auto [a,b]:pairs){
            const int c=lca(a,b);
            out.push_back(static_cast<u64>(static_cast<unsigned>(pxor[a]^pxor[b]^tag[c])));
        }
        return out;
    };
}

int main(int argc,char** argv){return bench(argc,argv,make_work);}
