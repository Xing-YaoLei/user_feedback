// Probe driver for the brute-force checks in run_tests.py.
//
// Reads arbitrary signed sparse/dense matrices from stdin:
//   line 1: m nq w          (m reference rows, nq query rows, width w)
//   next m lines: w integers each  -> reference rows
//   next nq lines: w integers each -> query rows
// Emits one "index score" line per query, using n30::build_index +
// n30::solve (the same code path as the benchmark binary).
#include <cstdio>
#include <vector>

#include "n30_fast.hpp"

int main() {
    int m, nq, w;
    if (std::scanf("%d %d %d", &m, &nq, &w) != 3) return 0;
    std::vector<n30::VI> reference(m, n30::VI(w));
    std::vector<n30::VI> query(nq, n30::VI(w));
    for (int r = 0; r < m; ++r)
        for (int d = 0; d < w; ++d)
            std::scanf("%d", &reference[r][d]);
    for (int r = 0; r < nq; ++r)
        for (int d = 0; d < w; ++d)
            std::scanf("%d", &query[r][d]);

    n30::SparseIndex idx = n30::build_index(reference, query);
    std::vector<n30::u64> out = n30::solve(idx);
    for (std::size_t k = 0; k < out.size(); k += 2) {
        std::printf("%lld %lld\n",
                    static_cast<long long>(out[k]),
                    static_cast<long long>(out[k + 1]));
    }
    return 0;
}
