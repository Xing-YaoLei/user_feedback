// AI-20261211-N22 - monitored rising-chain lengths, exact, O(n log R).
//
// Semantics match the reference DP in N22.cpp bit for bit:
//
//   best[i] = 1 + max{ best[j] : max(0, i-width) <= j < i, values[j] < values[i] }
//
// so consecutive chain entries are at most `width` apart, equal readings never
// extend a chain (strictly less), and skipping intermediate observations is
// allowed.
//
// The reference scans the whole window for every point (O(n * width)). Here the
// same recurrence is evaluated with two coupled structures over the compressed
// reading values (rank 0 = smallest reading):
//
//   * one monotone queue per rank (positions with strictly decreasing best),
//     whose front is the largest best of that rank still inside the window;
//   * a segment tree over ranks holding each rank's current queue front, so the
//     prefix maximum over ranks < rank(i) is exactly
//     max{ best[j] : j in window, values[j] < values[i] }.
//
// Expiry is exact: positions leave the window in increasing order and each one
// is retired once, so a leaf always equals the true window maximum of its rank -
// no lazy cleanup, no approximation. Cost O(n log R) time, O(n) memory.
#pragma once

#include <algorithm>
#include <cstddef>
#include <vector>

namespace n22 {

inline std::vector<int> rising_chain_lengths(const std::vector<int>& values, int width) {
    const std::size_t n = values.size();
    std::vector<int> best(n, 1);
    if (n == 0 || width < 1) return best;  // nothing can bridge a point

    // ---- compress readings to ranks 0..R-1 (rank 0 is the smallest) ----
    int lo = values[0];
    int hi = values[0];
    for (std::size_t i = 1; i < n; ++i) {
        if (values[i] < lo) lo = values[i];
        if (values[i] > hi) hi = values[i];
    }
    std::vector<int> rank(n);
    int R;
    const long long span = static_cast<long long>(hi) - lo + 1;
    if (span <= 2 * static_cast<long long>(n) + 8) {
        R = static_cast<int>(span);
        for (std::size_t i = 0; i < n; ++i) rank[i] = values[i] - lo;
    } else {
        std::vector<int> sorted(values);
        std::sort(sorted.begin(), sorted.end());
        sorted.erase(std::unique(sorted.begin(), sorted.end()), sorted.end());
        R = static_cast<int>(sorted.size());
        for (std::size_t i = 0; i < n; ++i)
            rank[i] = static_cast<int>(
                std::lower_bound(sorted.begin(), sorted.end(), values[i]) - sorted.begin());
    }

    // ---- one flat buffer, sliced per rank by counting sort ----
    std::vector<int> start(static_cast<std::size_t>(R) + 1, 0);
    for (std::size_t i = 0; i < n; ++i) ++start[static_cast<std::size_t>(rank[i]) + 1];
    for (int r = 0; r < R; ++r) start[r + 1] += start[r];
    std::vector<int> head(static_cast<std::size_t>(R));
    std::vector<int> tail(static_cast<std::size_t>(R));
    for (int r = 0; r < R; ++r) head[r] = tail[r] = start[r];
    std::vector<int> slot(n, 0);  // positions, grouped by rank

    // ---- segment tree over ranks: max queue-front best per rank ----
    int size = 1;
    while (size < R) size <<= 1;
    std::vector<int> tree(static_cast<std::size_t>(size) * 2, 0);

    const auto set_leaf = [&](int r, int v) {
        int p = size + r;
        if (tree[p] == v) return;
        tree[p] = v;
        for (p >>= 1; p; p >>= 1) {
            const int nv = std::max(tree[p << 1], tree[p << 1 | 1]);
            if (tree[p] == nv) break;
            tree[p] = nv;
        }
    };
    const auto prefix_max = [&](int r) {  // max over ranks [0, r)
        int q = 0;
        int l = size;
        int rr = size + r;
        while (l < rr) {
            if (l & 1) {
                if (tree[l] > q) q = tree[l];
                ++l;
            }
            if (rr & 1) {
                --rr;
                if (tree[rr] > q) q = tree[rr];
            }
            l >>= 1;
            rr >>= 1;
        }
        return q;
    };

    int expired = 0;  // next position to leave the window
    for (std::size_t i = 0; i < n; ++i) {
        const int ii = static_cast<int>(i);
        // Live window is [low, ii-1]; use 64-bit so a huge `width` cannot wrap.
        const long long low = static_cast<long long>(ii) - static_cast<long long>(width);
        while (expired < low) {
            const int r = rank[expired];
            if (head[r] < tail[r] && slot[head[r]] == expired) {
                ++head[r];
                set_leaf(r, head[r] < tail[r] ? best[slot[head[r]]] : 0);
            }
            ++expired;
        }
        const int r = rank[ii];
        const int b = prefix_max(r) + 1;
        best[i] = b;
        while (head[r] < tail[r] && best[slot[tail[r] - 1]] <= b) --tail[r];
        slot[tail[r]++] = ii;
        set_leaf(r, best[slot[head[r]]]);
    }
    return best;
}

}  // namespace n22
