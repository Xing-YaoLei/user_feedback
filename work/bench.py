"""Benchmark mask7 vs naive_oracle / native_ref on the case-7 loads."""
import re, statistics, subprocess, time, pathlib, sys
W = pathlib.Path(__file__).resolve().parent.parent
B = W / "build"
WORK = W / "work"

def bench(exe, args, data, n=7, timing_re=None):
    ms, walls, rss = [], [], []
    for i in range(n):
        t0 = time.perf_counter()
        p = subprocess.run([str(exe), *args], input=data, capture_output=True)
        wall = (time.perf_counter() - t0) * 1000
        walls.append(wall)
        err = p.stderr.decode(errors="replace")
        out = p.stdout.decode(errors="replace")
        if timing_re:
            m = re.search(timing_re, out + err)
            ms.append(float(m.group(1)))
            if "rss_bytes=" in (out + err):
                r = re.search(r"rss_bytes=(-?\d+)", out + err)
                if r: rss.append(int(r.group(1)))
        if p.returncode != 0:
            print("ERR", exe, p.stderr.decode()[:500]); return
    print(f"{exe.name} {args}: wall med={statistics.median(walls):.2f} ms "
          f"min={min(walls):.2f} max={max(walls):.2f}")
    if ms: print(f"   reported ms med={statistics.median(ms):.4f} values={[round(x,3) for x in ms]}")
    if rss: print(f"   rss max={max(rss)/1048576:.2f} MiB")

rev = (WORK / "r7_load.json").read_bytes()
base = (WORK / "s7_load.txt").read_bytes()
bench(B / "mask7", ["rev"], rev, n=7, timing_re=r"solve_format_ms=([0-9.]+)")
bench(B / "naive_oracle", [], rev, n=3)
bench(B / "mask7", ["base"], base, n=7, timing_re=r"milliseconds=([0-9.]+)")
bench(B / "native_ref", ["7", "baseline"], base, n=7, timing_re=r"milliseconds=([0-9.]+)")
