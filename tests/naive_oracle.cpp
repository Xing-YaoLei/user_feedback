// Independent reference oracle for the CODE-007 revision contract.
//
// This is deliberately a completely separate, straightforward pixel-level
// implementation: for every version it materializes the active runs into a
// byte mask and runs the same row-major flood fill as the provided external
// host (sample/native.cpp), once per adjacency mode. It emits the same
// "R v mode count first area perimeter" protocol as src/main.cpp so
// run_tests.py can compare the interval component against this pixel oracle
// over all 6800 load versions.
//
// Build: clang++ -std=c++17 -O3 -DNDEBUG tests/naive_oracle.cpp -o build/naive_oracle
#include <cstdint>
#include <cstdio>
#include <iostream>
#include <string>
#include <vector>

#include "../src/json_min.hpp"

using mask7::JVal;

namespace {

struct Run { int y, l, r; };

struct QResult {
    int count = 0;
    int first = -1;
    long long area = 0;
    long long perimeter = 0;
};

// Pixel flood fill mirroring sample/native.cpp image_preview semantics.
QResult analyzeMask(std::vector<unsigned char>& pix, int H, int W, int mode,
                    int queryPixel, bool queryActive) {
    QResult res;
    std::vector<int> queue;
    for (int p = 0; p < H * W; ++p) {
        if (pix[p] != 1) continue;
        ++res.count;
        int first = p;
        long long area = 0, perimeter = 0;
        queue.clear();
        queue.push_back(p);
        pix[p] = 2;
        bool hitsQuery = false;
        for (size_t j = 0; j < queue.size(); ++j) {
            int pos = queue[j];
            int y = pos / W, col = pos % W;
            ++area;
            if (pos == queryPixel) hitsQuery = true;
            for (int dy = -1; dy <= 1; ++dy) {
                for (int dx = -1; dx <= 1; ++dx) {
                    if (!dx && !dy) continue;
                    bool side = (!dx || !dy);
                    if (!side && mode == 4) continue;
                    int yy = y + dy, xx = col + dx;
                    if (yy < 0 || yy >= H || xx < 0 || xx >= W ||
                        pix[yy * W + xx] == 0) {
                        if (side) ++perimeter;
                        continue;
                    }
                    int at = yy * W + xx;
                    if (pix[at] == 1) {
                        pix[at] = 2;
                        queue.push_back(at);
                    }
                }
            }
        }
        if (queryActive && hitsQuery) {
            res.first = first;
            res.area = area;
            res.perimeter = perimeter;
        }
    }
    return res;
}

std::string readStdin() {
    std::ios::sync_with_stdio(false);
    return std::string((std::istreambuf_iterator<char>(std::cin)),
                       std::istreambuf_iterator<char>());
}

}  // namespace

int main() {
    try {
        std::string data = readStdin();
        JVal root = mask7::parseJson(data);
        int W = static_cast<int>(root.at("width").asInt());
        std::vector<Run> runs;
        int H = 0;
        for (const JVal& rv : root.at("runs").asArr()) {
            const auto& a = rv.asArr();
            Run ru{static_cast<int>(a[0].asInt()),
                   static_cast<int>(a[1].asInt()),
                   static_cast<int>(a[2].asInt())};
            runs.push_back(ru);
            H = std::max(H, ru.y + 1);
        }
        int R = static_cast<int>(runs.size());
        std::vector<int> on;
        for (const JVal& v : root.at("on").asArr()) on.push_back(static_cast<int>(v.asInt()));
        struct Ver { int parent, flip, query; };
        std::vector<Ver> versions;
        for (const JVal& vv : root.at("versions").asArr()) {
            const auto& a = vv.asArr();
            versions.push_back({static_cast<int>(a[0].asInt()),
                                static_cast<int>(a[1].asInt()),
                                static_cast<int>(a[2].asInt())});
        }
        int N = static_cast<int>(versions.size());

        // Branch states as full byte arrays; each version copies its parent.
        std::vector<std::vector<unsigned char>> state(
            N + 1, std::vector<unsigned char>(R, 0));
        for (int i : on) state[0][i] = 1;
        for (int v = 1; v <= N; ++v) {
            const Ver& e = versions[v - 1];
            state[v] = state[e.parent];
            state[v][e.flip] ^= 1;
        }

        std::string out;
        out.reserve(static_cast<size_t>(N) * 48);
        for (int v = 1; v <= N; ++v) {
            const Ver& e = versions[v - 1];
            bool qActive = state[v][e.query] != 0;
            int qp = runs[e.query].y * W + runs[e.query].l;

            std::vector<unsigned char> baseMask(static_cast<size_t>(H) * W, 0);
            for (int i = 0; i < R; ++i) {
                if (!state[v][i]) continue;
                const Run& ru = runs[i];
                std::fill(baseMask.begin() + static_cast<size_t>(ru.y) * W + ru.l,
                          baseMask.begin() + static_cast<size_t>(ru.y) * W + ru.r, 1);
            }
            for (int mode : {4, 8}) {
                std::vector<unsigned char> pix = baseMask;
                QResult qr = analyzeMask(pix, H, W, mode, qp, qActive);
                if (qActive) {
                    out += "R " + std::to_string(v) + ' ' + std::to_string(mode) + ' ' +
                           std::to_string(qr.count) + ' ' + std::to_string(qr.first) + ' ' +
                           std::to_string(qr.area) + ' ' + std::to_string(qr.perimeter) + '\n';
                } else {
                    out += "R " + std::to_string(v) + ' ' + std::to_string(mode) + ' ' +
                           std::to_string(qr.count) + " -1 0 0\n";
                }
            }
        }
        std::fwrite(out.data(), 1, out.size(), stdout);
        return 0;
    } catch (const std::exception& e) {
        std::fprintf(stderr, "naive_oracle: error: %s\n", e.what());
        return 1;
    }
}
