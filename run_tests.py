#!/usr/bin/env python3
"""
AI-20261211-N08 本地测试入口（单线程）。

职责：
  1. 用 /usr/bin/clang++ -std=c++17 -O2 分别编译随题基线 N08.cpp 与优化解 solution.cpp；
  2. 功能正确性：
     - 变体 0（40 项，seed=17）核对 question.json 的结果指纹与 12 项预览；
     - 变体 0/1/2 × 多个 seed，对比基线与优化解的完整输出向量（3200 项逐元素），
       变体 2 含每 3 组一个 a=0 的退化情形；
  3. 边界探针（独立 C++ 程序，合成数据，直接对比朴素迭代与仿射快速幂）：
     count=0、a=0、b=0、全 0xFF 位模式、越过有符号范围、count 接近 36000 等；
  4. 性能：同机同编译设置下比较变体 1（3200 组）中位耗时，要求 <= 基线 1/30。

计时口径与题面一致：输入已驻留内存后开始计时，包含准备与结果组装，
取重复运行中位数；二进制内部已按该口径测量，这里再取多次进程运行的稳健值。
"""
import json
import os
import statistics
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CXX = "/usr/bin/clang++"
CXXFLAGS = ["-std=c++17", "-O2"]
BASELINE_SRC = os.path.join(HERE, "N08.cpp")
SOLUTION_SRC = os.path.join(HERE, "solution.cpp")
QUESTION = os.path.join(HERE, "question.json")

# 边界探针：同一进程内同时实现朴素迭代与仿射快速幂并逐位对比。
PROBE_SRC = r"""
#include <cstdint>
#include <cstdio>
#include <vector>
#include <random>
using u64 = uint64_t;

struct Affine { u64 mul; u64 add; };
static inline Affine compose(const Affine& q, const Affine& p) {
    return {q.mul * p.mul, q.mul * p.add + q.add};
}
static inline u64 lcg_jump(u64 a, u64 b, u64 x0, int count) {
    Affine power{a, b}, total{1, 0};
    int n = count;
    while (n > 0) {
        if (n & 1) total = compose(power, total);
        n >>= 1;
        if (n > 0) power = compose(power, power);
    }
    return total.mul * x0 + total.add;
}
static u64 naive(u64 a, u64 b, u64 x, int count) {
    for (int j = 0; j < count; ++j) x = a * x + b;
    return x;
}
int main() {
    struct Case { u64 a, b, x; int count; };
    std::vector<Case> cases = {
        {0, 0, 0, 0},
        {12345, 6789, 42, 0},                 // count=0 必须返回初值
        {0, 0, 0, 1},
        {0, 0, 0, 100},                      // a=0,b=0：第一步后恒为 0
        {0, 111111, 999, 1},                  // a=0：第一步起恒为 b
        {0, 111111, 999, 2},
        {0, 111111, 999, 35999},
        {1, 0, 777, 35999},                   // a=1,b=0：状态不变
        {1, 5, 0, 35999},                     // a=1：线性累加
        {0xFFFFFFFFFFFFFFFFULL, 0xFFFFFFFFFFFFFFFFULL,
         0xFFFFFFFFFFFFFFFFULL, 1},
        {0xFFFFFFFFFFFFFFFFULL, 0xFFFFFFFFFFFFFFFFULL,
         0xFFFFFFFFFFFFFFFFULL, 2},
        {0xFFFFFFFFFFFFFFFFULL, 0x8000000000000000ULL,
         0x8000000000000001ULL, 17},          // 越过有符号范围的位模式
        {0x8000000000000000ULL, 1, 0, 63},
        {2, 3, 1, 35999},
        {6364136223846793005ULL, 1442695040888963407ULL,
         0xDEADBEEFCAFEBABEULL, 35999},       // MMIX 风格常数
    };
    // 确定性随机用例：mt19937_64 生成全位宽参数
    std::mt19937_64 rng(20261212);
    for (int i = 0; i < 20000; ++i) {
        u64 a = rng(), b = rng(), x = rng();
        int count = static_cast<int>(rng() % 36000);
        cases.push_back({a, b, x, count});
    }
    // 额外固定 count 小值 0..50 全覆盖随机参数
    for (int c = 0; c <= 50; ++c)
        for (int k = 0; k < 200; ++k)
            cases.push_back({rng(), rng(), rng(), c});

    long checked = 0;
    for (const auto& tc : cases) {
        u64 want = naive(tc.a, tc.b, tc.x, tc.count);
        u64 got = lcg_jump(tc.a, tc.b, tc.x, tc.count);
        if (want != got) {
            std::printf("MISMATCH a=%llu b=%llu x=%llu count=%d want=%llu got=%llu\n",
                        (unsigned long long)tc.a, (unsigned long long)tc.b,
                        (unsigned long long)tc.x, tc.count,
                        (unsigned long long)want, (unsigned long long)got);
            return 1;
        }
        ++checked;
    }
    std::printf("PROBE_OK %ld cases\n", checked);
    return 0;
}
"""


def run(cmd):
    p = subprocess.run(cmd, capture_output=True, text=True, cwd=HERE)
    if p.returncode != 0:
        raise RuntimeError(
            "command failed (%d): %s\nstdout=%s\nstderr=%s"
            % (p.returncode, " ".join(cmd), p.stdout, p.stderr)
        )
    return p.stdout.strip()


def compile_src(src, out):
    subprocess.run([CXX, *CXXFLAGS, src, "-o", out], check=True, cwd=HERE)


def parse_summary(line):
    parts = line.split()
    return int(parts[0]), int(parts[1]), float(parts[2])


def full_values(binary, variant, seed):
    out = run([binary, str(variant), str(seed), "1", "all"])
    lines = out.splitlines()
    return [int(v) for v in lines[1].split()]


def main():
    results = []

    def record(name, ok, detail=""):
        results.append((name, ok, detail))
        print(("[PASS] " if ok else "[FAIL] ") + name + ((" — " + detail) if detail else ""))

    with tempfile.TemporaryDirectory() as td:
        base_bin = os.path.join(td, "bench_baseline")
        fast_bin = os.path.join(td, "bench")
        probe_bin = os.path.join(td, "probe")
        probe_src = os.path.join(td, "probe.cpp")
        with open(probe_src, "w") as f:
            f.write(PROBE_SRC)

        print("== 编译 ==")
        compile_src(BASELINE_SRC, base_bin)
        compile_src(SOLUTION_SRC, fast_bin)
        compile_src(probe_src, probe_bin)
        print("clang++", " ".join(CXXFLAGS), "-> baseline / solution / probe")

        print("\n== 1. 题面样例指纹与预览（variant=0, seed=17）==")
        out = run([fast_bin, "0", "17", "5", "values"]).splitlines()
        n, fp, ms = parse_summary(out[0])
        q = json.load(open(QUESTION, encoding="utf-8"))
        sample = q["随题样例"]
        preview = [int(v) for v in out[1].split()]
        record("结果项数=40", n == sample["结果项数"], "got=%d" % n)
        expected_fp = int(sample["结果指纹"])
        record("指纹=6404614618342029333", fp == expected_fp, "got=%d" % fp)
        record("12 项预览逐值一致", preview == sample["结果预览"], str(preview))

        print("\n== 2. 全向量逐元素对比基线（3200/40 项）==")
        for variant, count in ((0, 40), (1, 3200), (2, 3200)):
            for seed in (1, 2, 3, 17, 42, 99, 123456):
                vb = full_values(base_bin, variant, seed)
                vf = full_values(fast_bin, variant, seed)
                ok = len(vb) == count and vb == vf
                record(
                    "variant=%d seed=%d 全 %d 项逐位一致" % (variant, seed, count),
                    ok,
                    "" if ok else "first diff at %s" % next(
                        (i for i, (x, y) in enumerate(zip(vb, vf)) if x != y), "?"),
                )

        print("\n== 3. 边界探针（朴素迭代 vs 仿射快速幂，合成数据）==")
        probe_out = run([probe_bin])
        record("count=0 / a=0 / 全位宽回绕 / 近36000步 等探针",
               probe_out.startswith("PROBE_OK"), probe_out)

        print("\n== 4. 性能：variant=1（3200 组）中位耗时，目标 <= 基线 1/30 ==")
        base_times, fast_times = [], []
        for _ in range(7):
            _, _, t = parse_summary(run([base_bin, "1", "17", "5"]))
            base_times.append(t)
            _, _, t = parse_summary(run([fast_bin, "1", "17", "5"]))
            fast_times.append(t)
        bmed = statistics.median(base_times)
        fmed = statistics.median(fast_times)
        ratio = bmed / fmed if fmed > 0 else float("inf")
        print("baseline 各次中位(ms): %s" % [round(t, 5) for t in base_times])
        print("solution 各次中位(ms): %s" % [round(t, 5) for t in fast_times])
        print("baseline 中位 = %.5f ms，solution 中位 = %.5f ms，加速比 = %.1f x"
              % (bmed, fmed, ratio))
        record("加速比 >= 30x", ratio >= 30.0, "%.1f x（阈值 30.0x）" % ratio)

    failures = [r for r in results if not r[1]]
    print("\n== 汇总：%d 项检查，%d 项失败 ==" % (len(results), len(failures)))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
