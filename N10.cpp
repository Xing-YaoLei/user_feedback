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
auto make_work(int kind,unsigned seed){
    Input rng(seed);
    const int n=kind?6000:35;
    VI a(n,-1),b(n,-1),tag(n);
    for(int i=0;i<n;++i){
        tag[i]=rng.take(kind==2?2:4);
        if(i){a[i]=i-1;if(i%3)b[i]=rng.take(i);}
    }
    // Independent deep chains share leaf encodings. A shallow second child bounds reference size.
    for(int i=1;i<n;++i)if(b[i]>=0)b[i]=0;
    for(int i=0;i<n;i+=300){a[i]=-1;b[i]=-1;}
    return [=](bool fast){
        Out out;
        std::map<std::string,int> classes;std::vector<std::string> strings;
        for(int i=0;i<n;++i){
            std::string x=a[i]<0?"_":strings[a[i]],y=b[i]<0?"_":strings[b[i]];
            if(x>y)std::swap(x,y);
            strings.push_back(std::string("(")+char('a'+tag[i])+x+y+")");
            const auto it=classes.emplace(strings.back(),static_cast<int>(classes.size())+1);
            out.push_back(it.first->second);
        }
        return out;
    };
}

int main(int argc,char** argv){return bench(argc,argv,make_work);}
