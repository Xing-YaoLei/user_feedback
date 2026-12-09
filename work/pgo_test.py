"""PGO experiment for mask7 revision kernel (scratch, not part of deliverable)."""
import os, subprocess, pathlib, statistics, re, time, shutil
W = pathlib.Path(__file__).resolve().parent.parent
BUILD = W / "build"
WORK = W / "work"
PGO = WORK / "pgo"
PGO.mkdir(exist_ok=True)
CLANG = "/usr/bin/clang++"
PROFDATA = "/Library/Developer/CommandLineTools/usr/bin/llvm-profdata"
SRC = [str(W / "src" / "main.cpp"), str(W / "src" / "mask_core.cpp")]
load = (WORK / "r7_load.json").read_bytes()

def run(cmd, **kw):
    print("+", " ".join(cmd[:6]), "...")
    return subprocess.run(cmd, capture_output=True, text=True, cwd=str(W), **kw)

# 1. instrumented build
gen_bin = BUILD / "mask7_pgo_gen"
r = run([CLANG, "-std=c++17", "-O3", "-DNDEBUG", "-fprofile-instr-generate",
         *SRC, "-o", str(gen_bin)])
if r.returncode: print(r.stderr[-2000:]); raise SystemExit(1)
# 2. training run on the budget load
profraw = PGO / "train.profraw"
if profraw.exists(): profraw.unlink()
env = dict(os.environ); env["LLVM_PROFILE_FILE"] = str(profraw)
p = subprocess.run([str(gen_bin), "rev"], input=load, capture_output=True, env=env, cwd=str(W))
print("train rc", p.returncode, "profraw exists", profraw.exists(), profraw.stat().st_size if profraw.exists() else 0)
# 3. merge
data = PGO / "default.profdata"
r = run([PROFDATA, "merge", "-sparse", str(profraw), "-o", str(data)])
if r.returncode: print(r.stderr[-2000:]); raise SystemExit(1)
# 4. PGO-use build (with LTO)
use_bin = BUILD / "mask7_pgo_use"
r = run([CLANG, "-std=c++17", "-O3", "-DNDEBUG", "-flto",
         f"-fprofile-instr-use={data}", *SRC, "-o", str(use_bin)])
if r.returncode: print(r.stderr[-2000:]); raise SystemExit(1)
# 5. benchmark
vals = []
for i in range(9):
    t = time.perf_counter()
    p = subprocess.run([str(use_bin), "rev"], input=load, capture_output=True)
    wall = (time.perf_counter()-t)*1000
    m = re.search(rb"solve_format_ms=([0-9.]+)", p.stderr)
    vals.append(float(m.group(1)))
print("PGO+LTO solve_format med", statistics.median(vals), [round(x,1) for x in vals])
