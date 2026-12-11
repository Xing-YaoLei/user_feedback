import subprocess
import sys

BASE = "./build/baseline"
SOL = "./build/solution"


def run(binary, variant, seed, mode="all"):
    r = subprocess.run(
        [binary, str(variant), str(seed), "3", mode],
        capture_output=True, text=True,
    )
    if r.returncode != 0:
        raise RuntimeError(r.stderr)
    lines = r.stdout.splitlines()
    head = lines[0].split()
    count, fingerprint = head[0], head[1]
    median_ms = float(head[2])
    values = lines[1].split() if len(lines) > 1 else []
    return count, fingerprint, values, median_ms


def main():
    seeds = [1, 2, 3, 7, 17, 42, 99, 12345, 2026, 31337]
    ok = True
    total = 0
    for variant in (0, 1, 2):
        for seed in seeds:
            total += 1
            bc, bf, bv, bt = run(BASE, variant, seed)
            sc, sf, sv, st = run(SOL, variant, seed)
            match = (bc, bf, bv) == (sc, sf, sv)
            ok &= match
            tag = "ok " if match else "FAIL"
            ratio = st / bt if bt else float("inf")
            print(
                f"[{tag}] v={variant} seed={seed:>5} n={sc} "
                f"fp={sf} base={bt:.4f}ms sol={st:.4f}ms ratio={ratio:.3f}"
            )
            if not match:
                print("  base head:", bc, bf)
                print("  sol  head:", sc, sf)
    print(f"checked {total} runs ->", "ALL MATCH" if ok else "FAILURES")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
