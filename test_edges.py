"""Order-independence and edge-case checks for solution.standard_error."""

import random
import sys

sys.path.insert(0, __file__.rsplit("/", 1)[0] or ".")
import fixture
import solution

bad = 0


def eq(name, cond, detail=""):
    global bad
    print(f"{'PASS' if cond else 'FAIL'}  {name}{': ' + detail if detail else ''}")
    if not cond:
        bad += 1


# 1. shuffled arrival order must not change the value
for a, b, seed in ((0, 0, 13), (1, 0, 13), (0, 1, 13), (1, 1, 13), (1, 1, 2027)):
    rows = fixture.observations(a, b, seed)
    base = solution.standard_error(rows)
    same = True
    r = random.Random(seed + 1)
    for _ in range(20):
        copy = list(rows)
        r.shuffle(copy)
        if solution.standard_error(copy) != base:
            same = False
            break
    eq(f"order-independent a={a} b={b} seed={seed}", same, f"{base!r}")

# 2. reversed / re-paired side column order must not change the value
rows = fixture.observations(1, 1, 13)
base = solution.standard_error(rows)
flipped = [(i, 1 - s, v) for i, s, v in rows]
eq("side-label permutation", solution.standard_error(flipped) == base, repr(base))

# 3. threshold boundary: value exactly 0.6 is NOT a hit (strict >)
edge = [(0, 0, 0.6), (0, 1, 0.5), (1, 0, 0.6000000000000001), (1, 1, 0.5),
        (2, 0, 0.5), (2, 1, 0.5), (3, 0, 0.9), (3, 1, 0.9)]
# trial means: 0, 0.5, 0, 1  -> m = 0.375 ; var = ((.375)^2*2? ) compute directly
means = [0.0, 0.5, 0.0, 1.0]
m = sum(means) / 4
var = sum((x - m) ** 2 for x in means) / 3
exp = (var / 4) ** 0.5
got = solution.standard_error(edge)
eq("threshold strict >", abs(got - exp) <= 1e-15 * max(1.0, exp), f"got {got!r} exp {exp!r}")

# 4. non-contiguous ids rejected
try:
    solution.standard_error([(0, 0, 0.1), (0, 1, 0.1), (2, 0, 0.1), (2, 1, 0.1)])
    eq("sparse ids rejected", False)
except ValueError:
    eq("sparse ids rejected", True)

# 5. three rows for one id rejected
try:
    solution.standard_error([(0, 0, 0.1), (0, 1, 0.1), (0, 0, 0.1), (1, 0, 0.1),
                             (1, 1, 0.1), (1, 0, 0.1)])
    eq("triple-row id rejected", False)
except ValueError:
    eq("triple-row id rejected", True)

# 6. zero variance -> exactly 0.0
zero = [(i, s, 0.5) for i in range(5) for s in (0, 1)]
eq("zero variance", solution.standard_error(zero) == 0.0, repr(solution.standard_error(zero)))

# 7. accepts a re-iterable that is not a sequence (no len, no indexing)
class Rows:
    def __init__(self, data):
        self.data = data
    def __iter__(self):
        return iter(self.data)

rows = fixture.observations(1, 1, 61)
eq("re-iterable input", solution.standard_error(Rows(rows)) == solution.standard_error(rows),
   repr(solution.standard_error(rows)))

# 8. convenience (a, b, seed) form matches the explicit-row form
eq("convenience form", solution.standard_error(1, 1, 61) == solution.standard_error(rows),
   repr(solution.standard_error(1, 1, 61)))

# 9. odd row count rejected
try:
    solution.standard_error([(0, 0, 0.1), (0, 1, 0.1), (1, 0, 0.1)])
    eq("odd row count rejected", False)
except ValueError:
    eq("odd row count rejected", True)

print()
print("ALL EDGE CHECKS PASSED" if not bad else f"{bad} EDGE CHECK(S) FAILED")
sys.exit(1 if bad else 0)
