// O(n) solver for AI-20261211-N28 ("两个候选位置报了相同传播代价").
//
// Contract (identical to the reference N28.cpp):
//   for every axis position i, among *valid* stations j pick
//       score(i, j) = costs[j] + (i - j)^2
//   minimising score; on an exact tie keep the SMALLER station index j.
//   Emit, for each i in order, the pair (min score, chosen j).
//
// Because (i - j)^2 = i^2 - 2j*i + j^2, minimising score is the same as
// minimising the line  L_j(i) = (-2j)*i + (j^2 + costs[j])  and adding i^2
// afterwards.  Station indices are scanned in increasing j, so the line slopes
// (-2j) are strictly decreasing; query positions i are increasing as well.
// That is exactly the monotone form of the lower-envelope (squared distance
// transform) of Felzenszwalb & Huttenlocher, evaluated with exact int64
// arithmetic -- no floating point anywhere, so ties are decided precisely.
//
// Tie rule: at an integer position i the boundary value s(p, q) is defined as
// the smallest i for which parabola q is *strictly* cheaper than parabola p.
// Positions before s keep p, so i == crossing keeps the smaller index.
#pragma once

#include <cstdint>
#include <limits>
#include <vector>

using i64 = int64_t;
using u64 = uint64_t;
using VI = std::vector<int>;
using VL = std::vector<i64>;
using Out = std::vector<uint64_t>;

namespace n28 {

// floor(a / b) for b > 0, with C++ truncation corrected to true floor.
inline i64 floor_div(i64 a, i64 b) {
    i64 q = a / b;
    if ((a % b != 0) && ((a < 0) != (b < 0))) --q;
    return q;
}

// Smallest integer i such that L_q(i) < L_p(i), for p < q.
// L_j(i) = (-2j) i + A_j, A_j = j^2 + f[j].
// L_q < L_p  <=>  i > (A_q - A_p) / (2 (q - p)).
inline i64 boundary(i64 p, i64 q, const VL& A) {
    const i64 num = A[q] - A[p];
    const i64 den = 2 * (q - p);           // > 0, since q > p
    return floor_div(num, den) + 1;
}

// Solve one axis.  `valid[j] != 0` marks a usable station.
inline Out solve(const VL& costs, const VI& valid) {
    const int n = static_cast<int>(costs.size());

    // Collect usable stations and precompute A_j = j^2 + costs[j].
    VL A(n);
    std::vector<int> site;
    site.reserve(n);
    for (int j = 0; j < n; ++j) {
        if (!valid[j]) continue;
        A[j] = static_cast<i64>(j) * j + costs[j];
        site.push_back(j);
    }

    Out out;
    out.reserve(static_cast<std::size_t>(n) * 2);
    if (site.empty()) {                    // no usable station anywhere
        const uint64_t none = static_cast<uint64_t>(std::numeric_limits<i64>::max());
        for (int i = 0; i < n; ++i) {
            out.push_back(none);
            out.push_back(static_cast<uint64_t>(-1));
        }
        return out;
    }

    // Build the lower envelope.  v[k] are the surviving station indices in
    // order; z[k] is the first position at which v[k] beats every earlier
    // line, with z[0] = -infinity and z[k+1] = +infinity as trailing sentinel.
    const i64 NEG = std::numeric_limits<i64>::min();
    const i64 POS = std::numeric_limits<i64>::max();
    const int m = static_cast<int>(site.size());
    std::vector<int> v(m);        // v[0..k] are the hull lines
    std::vector<i64> z(m + 1);    // z[0..k] plus one trailing sentinel
    int k = 0;
    v[0] = site[0];
    z[0] = NEG;
    z[1] = POS;
    for (int idx = 1; idx < m; ++idx) {
        const int q = site[idx];
        i64 s = boundary(v[k], q, A);
        while (s <= z[k]) {                // v[k] is never the unique minimum
            --k;
            s = boundary(v[k], q, A);      // z[0] == NEG guarantees k >= 0
        }
        ++k;
        v[k] = q;
        z[k] = s;
        z[k + 1] = POS;
    }

    // Sweep query positions left to right; the pointer only moves forward.
    int ptr = 0;
    for (int i = 0; i < n; ++i) {
        while (z[ptr + 1] <= i) ++ptr;
        const int j = v[ptr];
        const i64 d = static_cast<i64>(i) - j;
        const i64 value = costs[j] + d * d;   // exact, matches reference form
        out.push_back(static_cast<uint64_t>(value));
        out.push_back(static_cast<uint64_t>(j));
    }
    return out;
}

}  // namespace n28
