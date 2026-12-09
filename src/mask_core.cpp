// Implementation of the CODE-007 interval-mask analysis core.
#include "mask_core.h"

#include <algorithm>
#include <cctype>
#include <climits>
#include <cstdio>
#include <cstring>
#include <sstream>
#include <stdexcept>
#include <sys/resource.h>

namespace mask7 {

namespace {

// ===========================================================================
// Fast revision JSON parser (schema-specific, allocation-light).
// ===========================================================================
size_t findQuotedKey(const std::string& s, const std::string& key) {
    std::string pat = "\"" + key + "\"";
    size_t p = s.find(pat);
    if (p == std::string::npos)
        throw std::runtime_error("rev json: missing key '" + key + "'");
    return p + pat.size();
}

// Returns the content span [lo, hi) of the array value that first occurs at
// or after `after`. Bracket matching is string/escape aware.
std::pair<size_t, size_t> arraySpan(const std::string& s, size_t after) {
    size_t open = s.find('[', after);
    if (open == std::string::npos) throw std::runtime_error("rev json: missing array");
    int depth = 0;
    bool inStr = false;
    for (size_t i = open; i < s.size(); ++i) {
        char c = s[i];
        if (inStr) {
            if (c == '"') inStr = false;
            else if (c == '\\' && i + 1 < s.size()) ++i;
            continue;
        }
        if (c == '"') inStr = true;
        else if (c == '[') ++depth;
        else if (c == ']') {
            --depth;
            if (depth == 0) return {open + 1, i};
        }
    }
    throw std::runtime_error("rev json: unterminated array");
}

bool scanInt(const std::string& s, size_t& pos, size_t end, long long& out) {
    while (pos < end) {
        char c = s[pos];
        if (std::isdigit(static_cast<unsigned char>(c)) || c == '-') break;
        ++pos;
    }
    if (pos >= end) return false;
    bool neg = false;
    if (s[pos] == '-') { neg = true; ++pos; }
    long long v = 0;
    bool any = false;
    while (pos < end && std::isdigit(static_cast<unsigned char>(s[pos]))) {
        v = v * 10 + (s[pos] - '0');
        ++pos;
        any = true;
    }
    if (!any) return false;
    out = neg ? -v : v;
    return true;
}

std::vector<long long> intsInSpan(const std::string& s, size_t lo, size_t hi) {
    std::vector<long long> nums;
    size_t pos = lo;
    long long v;
    while (scanInt(s, pos, hi, v)) nums.push_back(v);
    return nums;
}

// ===========================================================================
// Canonical row-segment mesh shared by the static and revision paths.
// ===========================================================================
struct SegList {
    int H = 0;
    int W = 0;
    int M = 0;                 // number of canonical segments in current state
    std::vector<int> L, R;     // half-open columns
    std::vector<int> firstId;  // y*W + L
    std::vector<long long> pm; // exposed side edges before DSU aggregation
    std::vector<int> rowStart; // size H+1; row y owns [rowStart[y],rowStart[y+1])

    void reserveCap(int cap, int Hh) {
        L.resize(cap); R.resize(cap); firstId.resize(cap); pm.resize(cap);
        rowStart.assign(Hh + 1, 0);
        H = Hh;
    }
};

// Connectivity-only DSU with component statistics aggregated at union time.
struct Dsu {
    std::vector<int> parent, sz, first;
    std::vector<long long> area, perim;
    // Member linked lists for the lean revision path (walk one component's
    // segments without an O(M) find scan).
    std::vector<int> linkNext, linkTail;
    int count = 0;

    void allocate(int n) {
        parent.assign(n, -1);
        sz.assign(n, 0);
        first.assign(n, -1);
        area.assign(n, 0);
        perim.assign(n, 0);
        linkNext.assign(n, -1);
        linkTail.assign(n, -1);
    }
    void init(int m) {
        count = m;
        for (int i = 0; i < m; ++i) {
            parent[i] = i;
            sz[i] = 1;
        }
    }
    // Lean connectivity node/union with member linked lists, used by the
    // level-2 mode-8 DSU whose nodes are mode-4 component roots.
    void initLeanNode(int i) {
        parent[i] = i;
        sz[i] = 1;
        linkNext[i] = -1;
        linkTail[i] = i;
    }
    void uniteLean(int a, int b) {
        a = find(a);
        b = find(b);
        if (a == b) return;
        if (sz[a] < sz[b]) std::swap(a, b);
        parent[b] = a;
        sz[a] += sz[b];
        linkNext[linkTail[a]] = b;  // concatenate b's member list
        linkTail[a] = linkTail[b];
        --count;
    }
    void initNode(int i, int f, long long len, long long pm) {
        parent[i] = i;
        sz[i] = 1;
        first[i] = f;
        area[i] = len;
        perim[i] = pm;
    }
    void setStat(int i, int f, long long a, long long p) {
        first[i] = f; area[i] = a; perim[i] = p;
    }
    int find(int x) {
        while (parent[x] != x) {
            parent[x] = parent[parent[x]];  // path halving
            x = parent[x];
        }
        return x;
    }
    // Unions and returns the surviving root (or the existing root if already
    // connected). Statistics of the two roots are merged.
    int unite(int a, int b) {
        a = find(a);
        b = find(b);
        if (a == b) return a;
        if (sz[a] < sz[b]) std::swap(a, b);
        parent[b] = a;
        sz[a] += sz[b];
        area[a] += area[b];
        perim[a] += perim[b];
        first[a] = std::min(first[a], first[b]);
        --count;
        return a;
    }
};

inline bool bitOnPtr(const uint64_t* bits, int i) {
    return ((bits[i >> 6] >> (i & 63)) & 1ULL) != 0;
}

// Enumerate every contacting segment pair between adjacent rows. A pair is a
// contact under 8-connectivity iff the half-open column intervals overlap or
// meet at a boundary (nearest pixel columns differ by at most one). `ov` is
// the strict overlap column count (0 for a pure corner/boundary contact).
template <class F>
void sweepContacts(const SegList& segs, F&& emit) {
    for (int y = 0; y + 1 < segs.H; ++y) {
        int a0 = segs.rowStart[y];
        int a1 = segs.rowStart[y + 1];
        int b0 = segs.rowStart[y + 1];
        int b1 = segs.rowStart[y + 2];
        int j = b0;
        for (int a = a0; a < a1; ++a) {
            int al = segs.L[a], ar = segs.R[a];
            while (j < b1 && segs.R[j] < al) ++j;  // B entirely left with a gap
            for (int b = j; b < b1; ++b) {
                int bl = segs.L[b], br = segs.R[b];
                if (bl > ar) break;  // B starts to the right with a gap
                int ov = std::min(ar, br) - std::max(al, bl);
                if (ov < 0) ov = 0;
                emit(a, b, ov);
            }
        }
    }
}

// Single sweep over adjacent-row contact pairs that simultaneously builds
// both connectivity DSUs and applies the perimeter correction.
//
// Every canonical segment starts with gross perimeter 2*len + 2 (top+bottom
// unit edges plus the two end edges). For an overlap of `ov` columns between
// an upper and lower segment, the same ov horizontal unit edges were counted
// once as the upper segment's bottom and once as the lower segment's top; the
// union boundary therefore loses 2*ov exposed edges, applied to the merged DSU
// root. Boundary-only contacts (ov == 0, corner touch) merge under mode 8 but
// change no side-edge count. A null Dsu pointer skips that adjacency mode.
void analyzeSweep(const SegList& segs, Dsu* d4, Dsu* d8) {
    sweepContacts(segs, [&](int a, int b, int ov) {
        if (ov > 0) {
            if (d4) {
                int r = d4->unite(a, b);
                d4->perim[r] -= 2LL * ov;
            }
            if (d8) {
                int r = d8->unite(a, b);
                d8->perim[r] -= 2LL * ov;
            }
        } else if (d8) {
            d8->unite(a, b);  // pure corner contact: mode 8 only
        }
    });
}

BaseOutput collectBase(const SegList& segs, int mode) {
    Dsu dsu;
    dsu.allocate(segs.M);
    dsu.init(segs.M);
    for (int s = 0; s < segs.M; ++s) {
        long long len = segs.R[s] - segs.L[s];
        dsu.setStat(s, segs.firstId[s], len, 2LL * len + 2);
    }
    if (mode == 4) analyzeSweep(segs, &dsu, nullptr);
    else analyzeSweep(segs, nullptr, &dsu);

    BaseOutput out;
    long long totalArea = 0, totalPerim = 0;
    for (int s = 0; s < segs.M; ++s) {
        if (dsu.find(s) != s) continue;  // root
        Component c{dsu.first[s], dsu.area[s], dsu.perim[s]};
        out.components.push_back(c);
        totalArea += c.area;
        totalPerim += c.perimeter;
    }
    std::sort(out.components.begin(), out.components.end(),
              [](const Component& a, const Component& b) { return a.first < b.first; });
    out.area = totalArea;
    out.perimeter = totalPerim;
    return out;
}

}  // namespace

// ===========================================================================
// Public revision JSON parser.
// ===========================================================================
RevInput parseRevJson(const std::string& data) {
    RevInput in;
    long long w = 0;
    size_t wp = findQuotedKey(data, "width");
    size_t wpos = wp;
    if (!scanInt(data, wpos, data.size(), w)) throw std::runtime_error("rev json: bad width");
    in.width = static_cast<int>(w);
    if (in.width <= 0) throw std::runtime_error("rev: width must be positive");

    auto runsSpan = arraySpan(data, findQuotedKey(data, "runs"));
    std::vector<long long> rn = intsInSpan(data, runsSpan.first, runsSpan.second);
    if (rn.size() % 3 != 0) throw std::runtime_error("rev: runs must be triples");
    in.runs.reserve(rn.size() / 3);
    for (size_t i = 0; i + 2 < rn.size(); i += 3)
        in.runs.push_back(Run{static_cast<int>(rn[i]),
                               static_cast<int>(rn[i + 1]),
                               static_cast<int>(rn[i + 2])});

    auto onSpan = arraySpan(data, findQuotedKey(data, "on"));
    for (long long v : intsInSpan(data, onSpan.first, onSpan.second))
        in.on.push_back(static_cast<int>(v));

    auto verSpan = arraySpan(data, findQuotedKey(data, "versions"));
    std::vector<long long> vn = intsInSpan(data, verSpan.first, verSpan.second);
    if (vn.size() % 3 != 0) throw std::runtime_error("rev: versions must be triples");
    in.versions.reserve(vn.size() / 3);
    for (size_t i = 0; i + 2 < vn.size(); i += 3)
        in.versions.push_back(std::array<int, 3>{
            static_cast<int>(vn[i]), static_cast<int>(vn[i + 1]),
            static_cast<int>(vn[i + 2])});
    return in;
}

// ===========================================================================
// Public static base API.
// ===========================================================================
BaseOutput analyzeBase(int H, int W, int mode,
                       const std::vector<std::vector<std::pair<int, int>>>& rows) {
    if (mode != 4 && mode != 8) throw std::runtime_error("mask: mode must be 4 or 8");
    if (H <= 0 || W <= 0 || static_cast<int>(rows.size()) != H)
        throw std::runtime_error("mask: bad dimensions/rows");

    int totalIntervals = 0;
    for (const auto& r : rows) totalIntervals += static_cast<int>(r.size());
    SegList segs;
    segs.reserveCap(totalIntervals, H);

    // Merge each row's intervals defensively (the base contract already merges
    // touching intervals; the merge is idempotent for canonical input).
    for (int y = 0; y < H; ++y) {
        segs.rowStart[y] = segs.M;
        int curL = 0, curR = 0;
        bool have = false;
        for (auto [l, r] : rows[y]) {
            if (l < 0 || r <= l || r > W) throw std::runtime_error("mask: invalid interval");
            if (!have) {
                curL = l; curR = r; have = true;
            } else if (l <= curR) {
                curR = std::max(curR, r);
            } else {
                segs.L[segs.M] = curL;
                segs.R[segs.M] = curR;
                segs.firstId[segs.M] = y * W + curL;
                ++segs.M;
                curL = l; curR = r;
            }
        }
        if (have) {
            segs.L[segs.M] = curL;
            segs.R[segs.M] = curR;
            segs.firstId[segs.M] = y * W + curL;
            ++segs.M;
        }
        segs.rowStart[y + 1] = segs.M;
    }

    return collectBase(segs, mode);
}

// ===========================================================================
// Public revision API.
// ===========================================================================
RevOutput solveRev(const RevInput& in) {
    if (in.width <= 0) throw std::runtime_error("rev: width must be positive");
    const int n = static_cast<int>(in.runs.size());
    const int N = static_cast<int>(in.versions.size());

    int H = 0;
    for (const Run& ru : in.runs) {
        if (ru.y < 0 || ru.l < 0 || ru.r <= ru.l || ru.r > in.width)
            throw std::runtime_error("rev: invalid catalog run");
        H = std::max(H, ru.y + 1);
    }
    if (H <= 0) throw std::runtime_error("rev: no runs");

    // Spatial row index of catalog runs, sorted by left column.
    std::vector<std::vector<int>> byRow(H);
    for (int i = 0; i < n; ++i) byRow[in.runs[i].y].push_back(i);
    for (auto& v : byRow) {
        std::sort(v.begin(), v.end(), [&](int a, int b) {
            if (in.runs[a].l != in.runs[b].l) return in.runs[a].l < in.runs[b].l;
            return in.runs[a].r != in.runs[b].r ? in.runs[a].r < in.runs[b].r
                                                : a < b;
        });
    }

    // Branch states as a flat bitset array: row v holds state[v]'s active-run
    // bits (v = 0 is the catalog 'on' set). Each version copies its chosen
    // parent row and XORs the flipped run, matching the inheritance contract.
    const int words = std::max(1, (n + 63) / 64);
    std::vector<uint64_t> state(static_cast<size_t>(N + 1) * words, 0);
    auto rowPtr = [&](int v) -> uint64_t* {
        return state.data() + static_cast<size_t>(v) * words;
    };
    for (int idx : in.on) {
        if (idx < 0 || idx >= n) throw std::runtime_error("rev: 'on' run index out of range");
        rowPtr(0)[idx >> 6] |= 1ULL << (idx & 63);
    }
    for (int v = 1; v <= N; ++v) {
        const auto& e = in.versions[v - 1];
        int parent = e[0], flip = e[1];
        if (parent < 0 || parent >= v)
            throw std::runtime_error("rev: parent version must be in [0, current)");
        if (flip < 0 || flip >= n)
            throw std::runtime_error("rev: flip run index out of range");
        std::memcpy(rowPtr(v), rowPtr(parent), static_cast<size_t>(words) * sizeof(uint64_t));
        rowPtr(v)[flip >> 6] ^= 1ULL << (flip & 63);
    }

    RevOutput out;
    out.answers.resize(N);

    // Reusable per-version work storage (no per-version heap allocation).
    //
    // Two-level connectivity:
    //   d4     : 4-connectivity over canonical row segments with exact stats
    //            (area / side-exposed perimeter / first pixel).
    //   d8root : 8-connectivity is 4-connectivity plus corner-only contacts,
    //            so its nodes are the surviving d4 roots (~one per 4-block)
    //            and only the few boundary-contact pairs are unioned there.
    SegList segs;
    segs.reserveCap(n, H);
    std::vector<int> runSeg(n, -1);
    Dsu d4, d8root;
    d4.allocate(n);
    d8root.allocate(n);
    std::vector<std::pair<int, int>> corners;
    corners.reserve(1024);

    for (int v = 1; v <= N; ++v) {
        const uint64_t* bits = state.data() + static_cast<size_t>(v) * words;
        const auto& e = in.versions[v - 1];
        int q = e[2];
        if (q < 0 || q >= n) throw std::runtime_error("rev: query run index out of range");

        // Canonicalize active catalog runs per row, merging overlap/boundary
        // contacts so each segment is a maximal horizontal foreground run.
        segs.M = 0;
        for (int y = 0; y < H; ++y) {
            segs.rowStart[y] = segs.M;
            int curR = 0;
            int curSeg = -1;
            bool have = false;
            for (int idx : byRow[y]) {
                if (!bitOnPtr(bits, idx)) continue;
                int l = in.runs[idx].l, r = in.runs[idx].r;
                if (!have) {
                    curR = r; have = true;
                    curSeg = segs.M;
                    segs.L[segs.M] = l;
                    segs.R[segs.M] = r;
                    segs.firstId[segs.M] = y * in.width + l;
                    long long len = r - l;
                    d4.initNode(segs.M, y * in.width + l, len, 2LL * len + 2);
                    ++segs.M;
                    runSeg[idx] = curSeg;
                } else if (l <= curR) {
                    if (r > curR) {
                        curR = r;
                        segs.R[curSeg] = curR;
                        long long newLen = curR - segs.L[curSeg];
                        d4.area[curSeg] = newLen;
                        d4.perim[curSeg] = 2LL * newLen + 2;
                    }
                    runSeg[idx] = curSeg;
                } else {
                    // Start a new canonical segment.
                    curSeg = segs.M;
                    segs.L[segs.M] = l;
                    segs.R[segs.M] = r;
                    segs.firstId[segs.M] = y * in.width + l;
                    long long len = r - l;
                    d4.initNode(segs.M, y * in.width + l, len, 2LL * len + 2);
                    ++segs.M;
                    curR = r;
                    runSeg[idx] = curSeg;
                }
            }
            segs.rowStart[y + 1] = segs.M;
        }
        d4.count = segs.M;
        corners.clear();

        // Cross-row contacts. Overlapping columns are side adjacencies (mode
        // 4) and carry shared-side perimeter corrections; boundary-only
        // contacts are corner touches collected for the level-2 mode-8 DSU.
        sweepContacts(segs, [&](int a, int b, int ov) {
            if (ov > 0) {
                int r = d4.unite(a, b);
                d4.perim[r] -= 2LL * ov;
            } else {
                corners.emplace_back(a, b);
            }
        });

        // Level-2 mode-8 connectivity over the surviving mode-4 roots. The
        // root DSU is connectivity-only; mode-8 query statistics are summed
        // from the final d4 block aggregates along its member list.
        d8root.count = d4.count;
        for (int s = 0; s < segs.M; ++s) {
            if (d4.parent[s] == s) d8root.initLeanNode(s);
        }
        for (auto [a, b] : corners) {
            int ra = d4.find(a);
            int rb = d4.find(b);
            d8root.uniteLean(ra, rb);
        }

        RevAnswer& ans = out.answers[v - 1];
        ans.count4 = d4.count;
        ans.count8 = d8root.count;
        ans.queryActive = bitOnPtr(bits, q);
        if (ans.queryActive) {
            int sq = runSeg[q];
            if (sq < 0) throw std::runtime_error("rev: query run mapped to no segment");
            int r4 = d4.find(sq);
            ans.first4 = d4.first[r4];
            ans.area4 = d4.area[r4];
            ans.perimeter4 = d4.perim[r4];
            int r8 = d8root.find(r4);
            long long a8 = 0, p8 = 0;
            int f8 = INT_MAX;
            for (int r = r8; r >= 0; r = d8root.linkNext[r]) {
                a8 += d4.area[r];
                p8 += d4.perim[r];
                f8 = std::min(f8, d4.first[r]);
            }
            ans.first8 = f8;
            ans.area8 = a8;
            ans.perimeter8 = p8;
        }
    }
    return out;
}

// ===========================================================================
// Formatting / process diagnostics.
// ===========================================================================
std::string formatBase(const BaseOutput& out, double milliseconds, long long rssBytes) {
    std::ostringstream os;
    for (const Component& c : out.components)
        os << c.first << ' ' << c.area << ' ' << c.perimeter << '\n';
    os << "components=" << out.components.size()
       << " area=" << out.area
       << " perimeter=" << out.perimeter
       << " milliseconds=" << milliseconds
       << " rss_bytes=" << rssBytes << '\n';
    return os.str();
}

std::string formatRev(const std::vector<RevAnswer>& answers) {
    std::string out;
    out.reserve(answers.size() * 48);
    auto appendInt = [&](long long x) { out += std::to_string(x); };
    for (size_t i = 0; i < answers.size(); ++i) {
        const RevAnswer& a = answers[i];
        int v = static_cast<int>(i) + 1;
        if (a.queryActive) {
            out += "R "; appendInt(v); out += " 4 "; appendInt(a.count4);
            out.push_back(' '); appendInt(a.first4); out.push_back(' ');
            appendInt(a.area4); out.push_back(' '); appendInt(a.perimeter4); out.push_back('\n');
            out += "R "; appendInt(v); out += " 8 "; appendInt(a.count8);
            out.push_back(' '); appendInt(a.first8); out.push_back(' ');
            appendInt(a.area8); out.push_back(' '); appendInt(a.perimeter8); out.push_back('\n');
        } else {
            out += "R "; appendInt(v); out += " 4 "; appendInt(a.count4);
            out += " -1 0 0\n";
            out += "R "; appendInt(v); out += " 8 "; appendInt(a.count8);
            out += " -1 0 0\n";
        }
    }
    return out;
}

long long peakRssBytes() {
    struct rusage ru;
    if (getrusage(RUSAGE_SELF, &ru) != 0) return -1;
    return static_cast<long long>(ru.ru_maxrss);
}

}  // namespace mask7
