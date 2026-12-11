"""本题本地测试入口：正确性、平移不变性、误差与 tracemalloc 峰值。

用指定解释器运行：
    /Users/.../runtime/bin/python -I run_tests.py
"""

from __future__ import annotations

import json
import os
import sys
import tracemalloc
from pathlib import Path

# 固定单线程（须在 import numpy 前设置）
for _v in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
           "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
    os.environ.setdefault(_v, "1")

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from S04 import fixture  # 随题基线：可重放输入与标准结果
from solution import weighted_mean_abs_diff

LIMIT_BYTES = 1024 * 1024          # 1 MiB
REL_TOL = 1e-11
LARGE_SHIFT = 10 ** 15
PASS, FAIL = "PASS", "FAIL"
results = []


def check(name, ok, detail=""):
    results.append((name, ok, detail))
    print(f"[{PASS if ok else FAIL}] {name}" + (f" — {detail}" if detail else ""))


def measured_call(x, w):
    """仅跟踪从收到输入到输出返回之间的分配峰值（含 NumPy 数组与输出）。"""
    tracemalloc.start()
    try:
        out = weighted_mean_abs_diff(x, w)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    return out, peak


def brute_force(x, w):
    """基线同一公式：int64 全矩阵求和（小规模用于交叉验证）。"""
    xx = x[:, None]
    ww = w[:, None]
    return float(np.sum(np.abs(xx - x) * ww * w, dtype=np.int64)
                 / int(w.sum()) ** 2)


# 1) 人工小例子：手算可验证
x0 = np.array([0, 10], dtype=np.int64)
w0 = np.array([1, 1], dtype=np.int64)
got = weighted_mean_abs_diff(x0, w0)
check("手工小例 [0,10] 等权 => 5.0", got == 5.0, f"got={got}")

# 零权占位不影响结果
w0z = np.array([1, 1, 0, 0], dtype=np.int64)
x0z = np.array([0, 10, 999, -999], dtype=np.int64)
got_z = weighted_mean_abs_diff(x0z, w0z)
check("零权占位被忽略 => 5.0", got_z == 5.0, f"got={got_z}")

# 重复值
xr = np.array([3, 3, 7], dtype=np.int64)
wr = np.array([2, 1, 1], dtype=np.int64)
# 分子：仅 (3,7)/(7,3) 两对有差，权重积 3*1 每对 => 2*3*1*4=24，W=4 => 24/16
got_r = weighted_mean_abs_diff(xr, wr)
check("重复值情形 => 1.5", abs(got_r - 1.5) < 1e-15, f"got={got_r}")

# 与小规模暴力实现交叉验证
rng = np.random.default_rng(123)
for trial in range(5):
    n = int(rng.integers(2, 60))
    x = rng.integers(-500, 501, n)
    w = rng.integers(0, 30, n, dtype=np.int64)
    if w.sum() == 0:
        w[0] = 1
    got = weighted_mean_abs_diff(x, w)
    ref = brute_force(x, w)
    check(f"随机小例 #{trial} 对拍暴力实现",
          abs(got - ref) <= REL_TOL * max(1.0, abs(ref)),
          f"got={got!r} ref={ref!r}")

# 2) 随题夹具：tier 0（45 值）与 tier 1/2（2600 值，带 1e15 偏移）
for tier, seed in [(0, 17), (1, 17), (1, 1), (2, 17)]:
    data, ref_fn = fixture(np.random.default_rng(seed), tier)
    x, w = data["x"], data["w"]
    n = len(x)
    shifted = int(np.any(x != 0)) and int(np.max(np.abs(x))) >= LARGE_SHIFT // 2

    ref = ref_fn()[0]
    got, peak = measured_call(x, w)
    rel = abs(got - ref) / abs(ref)
    check(f"tier={tier} seed={seed} n={n} 对拍基线",
          rel <= REL_TOL, f"got={got!r} ref={ref!r} rel={rel:.3e}")
    check(f"tier={tier} seed={seed} 峰值 <=1MiB",
          peak <= LIMIT_BYTES, f"peak={peak} B ({peak / 1024:.1f} KiB)")

    # 平移不变性：再叠加不同的大公共偏移，读数必须相同
    for extra in (LARGE_SHIFT, -7 * LARGE_SHIFT, LARGE_SHIFT + 123456789):
        x2 = x + extra
        got2, peak2 = measured_call(x2, w)
        rel2 = abs(got2 - ref) / abs(ref)
        check(f"tier={tier} 平移 {extra:+d} 读数不变且达标",
              rel2 <= REL_TOL, f"rel={rel2:.3e} peak={peak2} B")
        check(f"tier={tier} 平移 {extra:+d} 峰值 <=1MiB",
              peak2 <= LIMIT_BYTES, f"peak={peak2} B")

# 3) 题面公开样例预览值
data0, _ = fixture(np.random.default_rng(17), 0)
preview = weighted_mean_abs_diff(data0["x"], data0["w"])
check("公开样例预览 63.21063251919666",
      abs(preview - 63.21063251919666) <= 1e-12, f"got={preview!r}")

# 4) 极端：全部零权
wz = np.zeros(10, dtype=np.int64)
check("全零权重返回 0.0", weighted_mean_abs_diff(np.arange(10), wz) == 0.0)

failed = [r for r in results if not r[1]]
print(json.dumps({"total": len(results), "failed": len(failed)}, ensure_ascii=False))
sys.exit(1 if failed else 0)
