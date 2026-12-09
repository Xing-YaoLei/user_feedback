// Command-line host for the CODE-007 mask analysis component.
//
//   mask7 base < base_input.txt
//       Base text contract: "H W MODE" then H rows of
//       "k l0 r0 l1 r1 ..." intervals. stdout: one "first area perimeter"
//       line per component in first-pixel order, then a summary line carrying
//       component/area/perimeter totals, analysis timing and peak RSS.
//
//   mask7 rev < revision_input.json
//       Extended revision contract (JSON). stdout: for every version v
//       (1..N) two lines
//           R v 4 count first area perimeter
//           R v 8 count first area perimeter
//       with first=-1 area=0 perimeter=0 when the queried run is background.
//       A timing/RSS report is written to stderr.
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <exception>
#include <iostream>
#include <iterator>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include "mask_core.h"

using namespace mask7;

namespace {

std::string readAllStdin() {
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);
    return std::string((std::istreambuf_iterator<char>(std::cin)),
                       std::istreambuf_iterator<char>());
}

// Fast whitespace-separated integer scanner over an in-memory buffer.
class FastScan {
public:
    explicit FastScan(const std::string& s) : s_(s) {}
    int nextInt() {
        skip();
        size_t i = pos_;
        int sign = 1;
        if (i < s_.size() && s_[i] == '-') { sign = -1; ++i; }
        long long v = 0;
        bool any = false;
        while (i < s_.size() && s_[i] >= '0' && s_[i] <= '9') {
            v = v * 10 + (s_[i] - '0');
            ++i;
            any = true;
        }
        if (!any) throw std::runtime_error("base input: expected integer at offset " +
                                           std::to_string(pos_));
        pos_ = i;
        return static_cast<int>(sign * v);
    }
private:
    void skip() {
        while (pos_ < s_.size()) {
            char c = s_[pos_];
            if (c == ' ' || c == '\t' || c == '\n' || c == '\r') ++pos_;
            else break;
        }
    }
    const std::string& s_;
    size_t pos_ = 0;
};

double msSince(std::chrono::steady_clock::time_point t0) {
    return std::chrono::duration<double, std::milli>(
               std::chrono::steady_clock::now() - t0)
        .count();
}

int runBase(const std::string& data) {
    FastScan in(data);
    int H = in.nextInt();
    int W = in.nextInt();
    int mode = in.nextInt();
    if (H <= 0 || W <= 0) throw std::runtime_error("base input: bad dimensions");
    std::vector<std::vector<std::pair<int, int>>> rows(H);
    for (int y = 0; y < H; ++y) {
        int k = in.nextInt();
        if (k < 0) throw std::runtime_error("base input: bad interval count");
        rows[y].reserve(k);
        for (int j = 0; j < k; ++j) {
            int l = in.nextInt();
            int r = in.nextInt();
            rows[y].emplace_back(l, r);
        }
    }
    auto t0 = std::chrono::steady_clock::now();
    BaseOutput out = analyzeBase(H, W, mode, rows);
    double analyzeMs = msSince(t0);
    std::string text = formatBase(out, analyzeMs, peakRssBytes());
    std::fwrite(text.data(), 1, text.size(), stdout);
    std::fprintf(stderr,
                 "mask7 base: H=%d W=%d mode=%d components=%zu analyze_ms=%.4f rss_bytes=%lld\n",
                 H, W, mode, out.components.size(), analyzeMs,
                 static_cast<long long>(peakRssBytes()));
    return 0;
}

int runRev(const std::string& data) {
    auto t0 = std::chrono::steady_clock::now();
    RevInput in = parseRevJson(data);
    double parseMs = msSince(t0);
    auto t1 = std::chrono::steady_clock::now();
    RevOutput ro = solveRev(in);
    double solveMs = msSince(t1);
    auto t2 = std::chrono::steady_clock::now();
    std::string text = formatRev(ro.answers);
    double formatMs = msSince(t2);
    std::fwrite(text.data(), 1, text.size(), stdout);
    std::fprintf(stderr,
                 "mask7 rev: versions=%zu runs=%zu parse_ms=%.4f solve_ms=%.4f "
                 "format_ms=%.4f solve_format_ms=%.4f rss_bytes=%lld\n",
                 ro.answers.size(), in.runs.size(), parseMs, solveMs, formatMs,
                 parseMs + solveMs + formatMs,
                 static_cast<long long>(peakRssBytes()));
    return 0;
}

void usage() {
    std::fprintf(stderr,
                 "usage: mask7 base < base.txt | mask7 rev < revision.json\n"
                 "CODE-007 interval mask analysis component (C++17).\n");
}

}  // namespace

int main(int argc, char** argv) {
    try {
        if (argc < 2) {
            usage();
            return 2;
        }
        std::string mode = argv[1];
        std::string data = readAllStdin();
        if (mode == "base") return runBase(data);
        if (mode == "rev") return runRev(data);
        usage();
        return 2;
    } catch (const std::exception& e) {
        std::fprintf(stderr, "mask7: error: %s\n", e.what());
        return 1;
    }
}
