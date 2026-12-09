"""Benchmark a mask7-family binary on the revision load. Usage: bench_bin.py BIN [runs]"""
import re, statistics, subprocess, sys, pathlib
W = pathlib.Path(__file__).resolve().parent.parent
binp = pathlib.Path(sys.argv[1])
runs = int(sys.argv[2]) if len(sys.argv) > 2 else 7
d = (W / "work" / "r7_load.json").read_bytes()
vals, walls = [], []
for _ in range(runs):
    import time
    t = time.perf_counter()
    p = subprocess.run([str(binp), "rev"], input=d, capture_output=True)
    walls.append((time.perf_counter() - t) * 1000)
    m = re.search(rb"solve_format_ms=([0-9.]+)", p.stderr)
    if not m:
        print("no timing; rc", p.returncode, p.stderr.decode()[:300]); sys.exit(1)
    vals.append(float(m.group(1)))
print(f"{binp.name}: internal med={statistics.median(vals):.2f} ms "
      f"vals={[round(v,1) for v in vals]} wall med={statistics.median(walls):.1f}")
