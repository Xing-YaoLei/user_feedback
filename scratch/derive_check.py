import math, sys, os
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import fixture

xs = fixture.observations(1, 1, 13)
a = xs[0]
P = sum(math.sin(t - a) for t in xs)
Q = sum(2 * math.sin((t - a) / 2) ** 2 for t in xs)
n = len(xs)
Pf = math.fsum(math.sin(t - a) for t in xs)
Qf = math.fsum(2 * math.sin((t - a) / 2) ** 2 for t in xs)
print("n =", n)
print("P  =", P, "Pf =", Pf)
print("Q  =", Q, "Qf =", Qf)
x = (Pf / n) ** 2
print("x =", x)
f = 1 - math.sqrt(1 - x)
f_stable = x / (1 + math.sqrt(1 - x))
print("1-sqrt(1-x) direct =", f)
print("x/(1+sqrt(1-x))    =", f_stable)
print("n*f =", n * f, " n*f_stable =", n * f_stable)
print("V via formula (f_stable) =", (Qf + n * f_stable) / n)
print("expected =", 3.7455084846328986e-13)
sx = math.fsum(math.cos(t) for t in xs)
sy = math.fsum(math.sin(t) for t in xs)
R = math.hypot(sx, sy) / n
print("1-R from fsum global =", 1 - R)
print("Qf/n =", Qf / n, " f_stable =", f_stable)
