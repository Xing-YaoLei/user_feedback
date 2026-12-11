// Optimized sparse inner-product search for AI-20261211-N30
// ("全是负相似度时空白参考能赢").
//
// The reference N30.cpp stores every vector as a dense w-wide row and computes
// all m*m inner products with an O(m^2*w) nested loop.  The generated vectors
// are sparse: only ~1.5% of the entries are nonzero.  Two structurally
// different kinds of dimension coexist:
//
//   * "hot" columns j with j % 199 == 0 (14 of the 2600 columns) that are
//     force-populated in nearly every vector, and
//   * "long-tail" columns whose nonzeros are scattered randomly.
//
// This module turns the reference matrix into two exact, lossless indexes:
//
//   * hot columns are stored transposed as contiguous per-column arrays, so a
//     query's hot contribution is one sequential multiply-add sweep per hot
//     dimension (the shape the optimizer vectorizes);
//   * every remaining nonzero lives in a CSR inverted index keyed by column,
//     so a query's long-tail nonzeros touch only reference rows that actually
//     share a dimension with it.
//
// The accumulator is seeded with zero, exactly the contribution of dimensions
// absent from either side, so zero-intersection comparisons score 0 and still
// take part in the ranking.  Rows are visited in ascending index order and the
// running best is replaced only on a strictly greater score, which reproduces
// the reference's "smallest reference index wins ties" rule bit for bit.
//
// All arithmetic stays in 32-bit signed integers: individual products are at
// most 50*47 = 2350 in magnitude and a full 2600-dimension dot product stays
// well below INT32_MIN/MAX; the final score is widened to int64 only when the
// output is assembled, matching the reference's i64 output type.
#pragma once

#include <cstddef>
#include <cstdint>
#include <limits>
#include <vector>

namespace n30 {

using i64 = std::int64_t;
using u64 = std::uint64_t;
using VI = std::vector<int>;

struct SparseIndex {
    int m = 0;        // number of reference rows
    int nq = 0;       // number of query rows (may differ from m in probes)
    int w = 0;
    int nhot = 0;

    // Hot columns, transposed: hot_col[h * m + r] is reference row r's value
    // in the h-th hot column (h in [0, nhot)).  int16 covers the full value
    // range and keeps each column sweep compact and sequential.
    std::vector<std::int16_t> hot_col;
    std::vector<std::int8_t> query_hot;   // nq rows * nhot columns, row-major

    // Long-tail (non-hot) nonzeros of the reference, CSR keyed by column.
    // cold_off[d] .. cold_off[d+1] spans the posting list of column d.
    std::vector<int> cold_off;             // size w + 1
    std::vector<std::int8_t> cold_val;     // posting values
    std::vector<int> cold_ref;             // posting reference row ids

    // Per-query long-tail nonzeros as (column, value) pairs, flattened in
    // query order.  qcold_off[q] .. qcold_off[q+1] spans query q's pairs.
    std::vector<int> qcold_off;             // size nq + 1
    std::vector<int> qcold_col;
    std::vector<std::int8_t> qcold_val;
};

// Build both indexes straight from the dense matrices the generator produces.
//
// The reference matrix is scanned only once.  During that scan:
//   * hot columns are transposed straight into hot_col;
//   * every cold nonzero is appended to three row-order flat pools and the
//     per-column counts are tallied;
// a second pass touches only the much smaller nonzero stream and performs a
// counting-sort style scatter into the column-keyed CSR arrays.  Rows are
// visited in ascending order, so each posting list is born sorted by row id.
// Hot-column positions are tracked with a stepping counter instead of a %199
// per element.  All temporary storage is freed again on return.
inline SparseIndex build_index(const std::vector<VI>& reference,
                               const std::vector<VI>& query) {
    SparseIndex idx;
    idx.m = static_cast<int>(reference.size());
    idx.nq = static_cast<int>(query.size());
    idx.w = idx.m ? static_cast<int>(reference[0].size()) : 0;
    const int m = idx.m, nq = idx.nq, w = idx.w;
    idx.nhot = w > 0 ? (w - 1) / 199 + 1 : 0;  // columns 0, 199, 398, ... < w
    const int nhot = idx.nhot;

    idx.hot_col.assign(static_cast<std::size_t>(nhot) * m, 0);
    idx.query_hot.assign(static_cast<std::size_t>(nq) * nhot, 0);
    idx.qcold_off.assign(nq + 1, 0);
    idx.cold_off.assign(w + 1, 0);

    // Row-order pools for the cold reference nonzeros.  Cold density is around
    // 1-1.5% of the m*w cells; the reserve carries enough slack that the pools
    // never reallocate on the generated inputs.
    const std::size_t cap = static_cast<std::size_t>(m) * w / 25 + 64;
    std::vector<int> row_col;
    std::vector<int> row_ref;
    std::vector<std::int8_t> row_val;
    row_col.reserve(cap);
    row_ref.reserve(cap);
    row_val.reserve(cap);
    std::vector<int> col_count(w, 0);

    // Single scan over the reference matrix.  Hot columns are d % 199 == 0,
    // so the first one sits at d = 0; `until` starts there and steps by 199.
    for (int r = 0; r < m; ++r) {
        const VI& row = reference[r];
        int until = 0;                   // next hot column position
        int h = 0;
        for (int d = 0; d < w; ++d) {
            if (d == until) {
                idx.hot_col[static_cast<std::size_t>(h) * m + r] =
                    static_cast<std::int16_t>(row[d]);
                ++h;
                until += 199;
            } else if (row[d] != 0) {
                row_col.push_back(d);
                row_ref.push_back(r);
                row_val.push_back(static_cast<std::int8_t>(row[d]));
                ++col_count[d];
            }
        }
    }

    // Column offsets and counting-sort scatter into CSR storage.
    for (int d = 0; d < w; ++d)
        idx.cold_off[d + 1] = idx.cold_off[d] + col_count[d];
    const std::size_t total = row_col.size();
    idx.cold_ref.resize(total);
    idx.cold_val.resize(total);
    std::vector<int> cursor(idx.cold_off.begin(), idx.cold_off.end() - 1);
    for (std::size_t k = 0; k < total; ++k) {
        const int p = cursor[row_col[k]]++;
        idx.cold_ref[p] = row_ref[k];
        idx.cold_val[p] = row_val[k];
    }

    // Query matrix: one scan, split into hot values and flat cold pairs.
    for (int r = 0; r < nq; ++r) {
        const VI& row = query[r];
        int until = 0;
        int h = 0;
        for (int d = 0; d < w; ++d) {
            if (d == until) {
                idx.query_hot[r * nhot + h] =
                    static_cast<std::int8_t>(row[d]);
                ++h;
                until += 199;
            } else if (row[d] != 0) {
                idx.qcold_col.push_back(d);
                idx.qcold_val.push_back(static_cast<std::int8_t>(row[d]));
            }
        }
        idx.qcold_off[r + 1] = static_cast<int>(idx.qcold_col.size());
    }
    return idx;
}

// Exact sparse counterpart of the reference inner-product scan.
// Returns the flat [index, score, index, score, ...] sequence, one pair per
// query, using the same integer types and tie-breaking as N30.cpp.
inline std::vector<u64> solve(const SparseIndex& idx) {
    const int m = idx.m, nq = idx.nq, nhot = idx.nhot;
    std::vector<u64> out;
    out.reserve(static_cast<std::size_t>(nq) * 2);

    // Reused across queries; one int32 per reference row, always L1-resident.
    std::vector<std::int32_t> acc(m);

    for (int q = 0; q < nq; ++q) {
        for (int r = 0; r < m; ++r) acc[r] = 0;

        // Hot dimensions: one contiguous sweep over the transposed column.
        const std::int8_t* qhot = idx.query_hot.data() +
                                  static_cast<std::size_t>(q) * nhot;
        for (int h = 0; h < nhot; ++h) {
            const int qv = qhot[h];
            if (qv == 0) continue;
            const std::int16_t* col =
                idx.hot_col.data() + static_cast<std::size_t>(h) * m;
            for (int r = 0; r < m; ++r) {
                acc[r] += static_cast<std::int32_t>(qv) *
                          static_cast<std::int32_t>(col[r]);
            }
        }

        // Long-tail dimensions: walk only the reference rows sharing a column.
        const int qbeg = idx.qcold_off[q];
        const int qend = idx.qcold_off[q + 1];
        for (int k = qbeg; k < qend; ++k) {
            const int d = idx.qcold_col[k];
            const int qv = idx.qcold_val[k];
            const int beg = idx.cold_off[d];
            const int end = idx.cold_off[d + 1];
            for (int p = beg; p < end; ++p) {
                acc[idx.cold_ref[p]] +=
                    qv * static_cast<std::int32_t>(idx.cold_val[p]);
            }
        }

        // Ascending scan + strict improvement => smallest index wins ties.
        // Starting from i64 min mirrors the reference exactly (a query whose
        // every score is negative still selects the least-negative row).
        i64 best = std::numeric_limits<i64>::min();
        int index = 0;
        for (int r = 0; r < m; ++r) {
            const i64 sum = acc[r];
            if (sum > best) {
                best = sum;
                index = r;
            }
        }
        out.push_back(static_cast<u64>(static_cast<std::uint32_t>(index)));
        out.push_back(static_cast<u64>(best));
    }
    return out;
}

}  // namespace n30
