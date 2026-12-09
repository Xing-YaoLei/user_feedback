import subprocess, pathlib
W = pathlib.Path(__file__).resolve().parent.parent
d = (W / "work" / "r7_load.json").read_bytes()
p = subprocess.run([str(W / "build" / "mask7_pgo_use"), "rev"], input=d, capture_output=True)
a = p.stdout.decode().splitlines()
b = (W / "work" / "oracle_out.txt").read_text().splitlines()
print("PGO binary exact vs oracle:", a == b, "rc", p.returncode, "lines", len(a))
if a != b:
    for i, (x, y) in enumerate(zip(a, b)):
        if x != y:
            print("first diff", i, repr(x), repr(y)); break
q = subprocess.run([str(W / "build" / "mask7_pgo_use"), "rev"],
                   input=(W / "work" / "r7_con.json").read_bytes(), capture_output=True)
print("contrast lines", len(q.stdout.splitlines()), "rc", q.returncode)
