import subprocess
import statistics

REPEATS = 21
SEEDS = [1, 7, 17, 42, 99]


def medians(binary, variant, seed):
    r = subprocess.run(
        [binary, str(variant), str(seed), str(REPEATS)],
        capture_output=True, text=True,
    )
    if r.returncode != 0:
        raise RuntimeError(r.stderr)
    return float(r.stdout.split()[2])


def main():
    for variant in (1, 2):
        base, sol = [], []
        for seed in SEEDS:
            base.append(medians("./build/baseline", variant, seed))
            sol.append(medians("./build/solution", variant, seed))
        bm = statistics.median(base)
        sm = statistics.median(sol)
        print(
            f"variant {variant}: baseline median={bm:.4f} ms, "
            f"solution median={sm:.4f} ms, ratio={sm / bm:.4f} "
            f"(limit 0.55, headroom={1 - (sm / bm) / 0.55:.1%})"
        )
        per_seed = ", ".join(f"{s / b:.3f}" for b, s in zip(base, sol))
        print(f"  per-seed ratios: {per_seed}")


if __name__ == "__main__":
    main()
