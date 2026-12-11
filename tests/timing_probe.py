import subprocess

def run(b, v, s, r):
    out = subprocess.run([b, str(v), str(s), str(r)], capture_output=True, text=True).stdout.split()
    return float(out[2])

for v in (1, 2):
    ref = [run('./build/reference', v, 17, 5) for _ in range(5)]
    sol = [run('./build/solution', v, 17, 5) for _ in range(5)]
    rm = sorted(ref)[2]
    sm = sorted(sol)[2]
    print('variant', v, 'ref %.2f ms' % rm, 'sol %.4f ms' % sm, 'speedup %.1fx' % (rm / sm))

print('sol v1 repeats=15:', run('./build/solution', 1, 17, 15))
