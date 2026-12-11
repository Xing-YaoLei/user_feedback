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

// Aho-Corasick count of every phrase inside text.
//   - overlapping occurrences each counted (state machine advances one char at a time)
//   - duplicate phrases each report their own original-index count (independent end nodes)
//   - phrases sharing a prefix each get their own node and their own total
// Preparation (automaton build) and result assembly are part of this call.
inline Out count_phrases(const std::string& text, const std::vector<std::string>& phrases) {
    const int p = static_cast<int>(phrases.size());
    static constexpr int K = 26;
    int max_len = 1;
    for (const auto& s : phrases) max_len = std::max<int>(max_len, static_cast<int>(s.size()));
    const std::size_t max_nodes = static_cast<std::size_t>(max_len) * p + 1;

    std::vector<int> nxt(max_nodes * K, -1);
    std::vector<int> fail(max_nodes, 0);
    std::vector<int> end_node(p, -1);
    std::size_t used = 1; // node 0 = root

    for (int i = 0; i < p; ++i) {
        std::size_t cur = 0;
        for (char ch : phrases[i]) {
            int c = ch - 'a';
            std::size_t slot = cur * K + c;
            if (nxt[slot] < 0) nxt[slot] = static_cast<int>(used++);
            cur = static_cast<std::size_t>(nxt[slot]);
        }
        end_node[i] = static_cast<int>(cur);
    }
    const std::size_t nodes = used;

    // BFS: failure links, and densify goto so the text scan needs no fallback loop.
    std::vector<int> order;
    order.reserve(nodes);
    order.push_back(0);
    std::deque<int> q;
    for (int c = 0; c < K; ++c) {
        int& r = nxt[static_cast<std::size_t>(c)];
        if (r < 0) r = 0;
        else { fail[r] = 0; q.push_back(r); }
    }
    while (!q.empty()) {
        int u = q.front();
        q.pop_front();
        order.push_back(u);
        std::size_t base = static_cast<std::size_t>(u) * K;
        std::size_t fbase = static_cast<std::size_t>(fail[u]) * K;
        for (int c = 0; c < K; ++c) {
            int v = nxt[base + c];
            if (v < 0) {
                nxt[base + c] = nxt[fbase + c];
            } else {
                fail[v] = nxt[fbase + c];
                q.push_back(v);
            }
        }
    }

    // One pass over the text: tally how often each state is reached.
    std::vector<u64> hits(nodes, 0);
    std::size_t state = 0;
    for (char ch : text) {
        state = static_cast<std::size_t>(nxt[state * K + (ch - 'a')]);
        ++hits[state];
    }
    // Propagate counts up failure links in reverse BFS order, so each node's total
    // includes every pattern ending at a suffix position -- without walking output
    // chains per occurrence (which explodes on high-repetition text).
    for (std::size_t i = order.size(); i-- > 0;) {
        std::size_t u = static_cast<std::size_t>(order[i]);
        if (u) hits[static_cast<std::size_t>(fail[u])] += hits[u];
    }

    Out out(static_cast<std::size_t>(p));
    for (int i = 0; i < p; ++i) out[static_cast<std::size_t>(i)] = hits[static_cast<std::size_t>(end_node[i])];
    return out;
}

#ifndef N04_NO_MAIN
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
    const int n=kind?450000:170, p=kind?130:8;
    std::string text;
    std::vector<std::string> phrases;
    for(int i=0;i<p;++i){
        std::string s(5+rng.take(10),'a');
        for(std::size_t j=2;j<s.size();++j)s[j]+=(kind==2?rng.take(2):rng.take(3));
        phrases.push_back(s);
    }
    while(text.size()<static_cast<unsigned>(n)){
        if(rng.take(6)==0)text+=phrases[rng.take(p)];
        else text+='a'+rng.take(3);
    }
    text.resize(n);
    return [=](bool){
        return count_phrases(text, phrases);
    };
}

int main(int argc,char** argv){return bench(argc,argv,make_work);}
#endif
