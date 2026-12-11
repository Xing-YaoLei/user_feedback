"""Run run_tests.py with the native backend disabled to exercise the
pure-NumPy fallback end-to-end (build/load failure simulation)."""
import os
import subprocess
import sys
import time
from pathlib import Path

WS = Path("/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runs/pro336/round-1/attempt-2/workspace")
PY = "/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python"

env = os.environ.copy()
env["BETA_SOLVER_NO_NATIVE"] = "1"
t0 = time.perf_counter()
p = subprocess.run([PY, str(WS / "run_tests.py")], cwd=str(WS),
                   capture_output=True, text=True, timeout=500, env=env)
dt = time.perf_counter() - t0
(WS / "scratch" / "run_tests_numpy_fallback_console.txt").write_text(
    p.stdout + "\n--- STDERR ---\n" + p.stderr, encoding="utf-8")
print(f"returncode={p.returncode} wall_seconds={dt:.2f}")
for line in p.stdout.strip().splitlines():
    if "speed" in line or "backend" in line or "RUN_TESTS" in line or "native" in line:
        print(line)
sys.exit(p.returncode)
