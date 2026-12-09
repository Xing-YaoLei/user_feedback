// Profiling driver: parse the load revision input once and run solveRev many
// times so `sample` can capture the hot path. Not part of the deliverable.
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <iterator>
#include <string>

#include "../src/mask_core.h"

using namespace mask7;

int main(int argc, char** argv) {
    const char* path = argc > 1 ? argv[1] : "work/r7_load.json";
    std::ifstream f(path, std::ios::binary);
    if (!f) { std::perror("open"); return 2; }
    std::string data((std::istreambuf_iterator<char>(f)),
                     std::istreambuf_iterator<char>());
    RevInput in = parseRevJson(data);
    int loops = argc > 2 ? std::atoi(argv[2]) : 30;
    for (int i = 0; i < loops; ++i) {
        RevOutput out = solveRev(in);
        std::fprintf(stderr, "loop %d answers=%zu\n", i + 1, out.answers.size());
    }
    return 0;
}
