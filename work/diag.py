"""Scratch diagnostics for CODE-007 revision load (not part of run_tests)."""
import json, pathlib, collections, time

W = pathlib.Path(__file__).resolve().parent
data = json.loads((W / "r7_load.json").read_text())
width = data["width"]
runs = [tuple(r) for r in data["runs"]]
on = set(data["on"])
versions = data["versions"]
print("width", width, "runs", len(runs), "on", len(on), "versions", len(versions))
print("first versions", versions[:5])

H = max(y for y, l, r in runs) + 1
print("H", H, "pixels", H * width)

# Branch states as byte sets (independent Python implementation).
states = [set(on)]
for v in range(1, len(versions) + 1):
    p, f, q = versions[v - 1]
    s = set(states[p])
    if f in s: s.remove(f)
    else: s.add(f)
    states.append(s)

v1 = states[1]
p0, f1, q1 = versions[0]
print("v1 parent", p0, "flip", f1, "query", q1,
      "flip was on?", f1 in on, "v1 active", len(v1), "query active", q1 in v1)

# --- Pixel BFS mode 4 for v1 (independent, mirrors native) ---
pix = bytearray(H * width)
for i in v1:
    y, l, r = runs[i]
    for x in range(l, r):
        pix[y * width + x] = 1

def pixel_count(mode):
    seen = bytearray(H * width)
    cnt = 0
    for p in range(H * width):
        if pix[p] != 1 or seen[p]:
            continue
        cnt += 1
        seen[p] = 1
        q = [p]
        for pos in q:
            y, x = divmod(pos, width)
            for dy in (-1, 0, 1):
                for dx in (-1, 0, 1):
                    if dy == 0 and dx == 0: continue
                    if mode == 4 and dy != 0 and dx != 0: continue
                    yy, xx = y + dy, x + dx
                    if 0 <= yy < H and 0 <= xx < width:
                        at = yy * width + xx
                        if pix[at] and not seen[at]:
                            seen[at] = 1
                            q.append(at)
    return cnt

t = time.perf_counter()
c4 = pixel_count(4)
c8 = pixel_count(8)
print(f"pixel oracle v1: count4={c4} count8={c8} ({(time.perf_counter()-t)*1000:.1f} ms)")

# --- Run-level DSU mode 4 with strict overlap (our C++ geometry contract) ---
by_row = collections.defaultdict(list)
for i, (y, l, r) in enumerate(runs):
    by_row[y].append(i)
for y in by_row: by_row[y].sort(key=lambda i: (runs[i][1], runs[i][2]))

parent = list(range(len(runs)))
def find(x):
    while parent[x] != x:
        parent[x] = parent[parent[x]]
        x = parent[x]
    return x
def union(a, b):
    ra, rb = find(a), find(b)
    if ra != rb: parent[rb] = ra

e4 = 0; e8 = 0
for i, (y, l, r) in enumerate(runs):
    for y2 in (y + 1,):  # each pair once from upper row
        for j in by_row.get(y2, []):
            yj, lj, rj = runs[j]
            ov = min(r, rj) - max(l, lj)
            if ov > 0:
                e4 += 1
                if i in v1 and j in v1: union(i, j)
            if lj <= r and l <= rj:
                e8 += 1
print("static edges4", e4, "edges8", e8)
roots = {find(i) for i in v1}
print("python run-DSU v1 mode4 components:", len(roots))

# Mode 8 DSU
parent2 = list(range(len(runs)))
def find2(x):
    while parent2[x] != x:
        parent2[x] = parent2[parent2[x]]; x = parent2[x]
    return x
for i, (y, l, r) in enumerate(runs):
    for j in by_row.get(y + 1, []):
        yj, lj, rj = runs[j]
        if lj <= r and l <= rj and i in v1 and j in v1:
            ra, rb = find2(i), find2(j)
            if ra != rb: parent2[rb] = ra
print("python run-DSU v1 mode8 components:", len({find2(i) for i in v1}))

# Edge counts among active v1
a4 = sum(1 for i,(y,l,r) in enumerate(runs) for j in by_row.get(y+1,[])
         if i in v1 and j in v1 and min(r,runs[j][2])-max(l,runs[j][1]) > 0)
a8 = sum(1 for i,(y,l,r) in enumerate(runs) for j in by_row.get(y+1,[])
         if i in v1 and j in v1 and runs[j][1] <= r and l <= runs[j][2])
print("active v1 edges4", a4, "edges8", a8)
