"""Launch profile_loop and attach macOS `sample` to capture the hot path."""
import subprocess, sys, pathlib, time, os
W = pathlib.Path(__file__).resolve().parent.parent
binp = str(W / "build" / "profile_loop")
inp = str(W / "work" / "r7_load.json")
p = subprocess.Popen([binp, inp, "60"], stdout=subprocess.DEVNULL,
                     stderr=subprocess.PIPE, text=True)
time.sleep(0.3)
try:
    s = subprocess.run(["/usr/bin/sample", str(p.pid), "6", "-mayDie"],
                       capture_output=True, text=True, timeout=30)
    (W / "work" / "sample_report.txt").write_text(s.stdout + "\n---STDERR---\n" + s.stderr)
    print("sample rc", s.returncode, "report bytes", len(s.stdout))
except Exception as e:
    print("sample failed:", e)
finally:
    try:
        out, err = p.communicate(timeout=30)
        print("profile_loop rc", p.returncode)
        print(err[-500:])
    except subprocess.TimeoutExpired:
        p.kill()
