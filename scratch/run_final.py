"""Run run_tests.py with the pinned interpreter; record rc and wall time."""
import subprocess
import sys
import time
from pathlib import Path

WS = Path("/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runs/pro336/round-1/attempt-2/workspace")
PY = "/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python"

t0 = time.perf_counter()
p = subprocess.run([PY, str(WS / "run_tests.py")], cwd=str(WS),
                   capture_output=True, text=True, timeout=500)
dt = time.perf_counter() - t0
(WS / "scratch" / "run_tests_final_console.txt").write_text(
    p.stdout + "\n--- STDERR ---\n" + p.stderr, encoding="utf-8")
print(f"returncode={p.returncode} wall_seconds={dt:.2f}")
print("last stdout lines:")
print("\n".join(p.stdout.strip().splitlines()[-6:]))
if p.stderr.strip():
    print("stderr tail:", p.stderr.strip().splitlines()[-5:])
sys.exit(p.returncode)
