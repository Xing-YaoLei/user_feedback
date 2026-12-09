"""Check same-row catalog interval relations in r7_load.json."""
import json, pathlib, collections
W = pathlib.Path(__file__).resolve().parent
data = json.loads((W / "r7_load.json").read_text())
runs = [tuple(r) for r in data["runs"]]
by_row = collections.defaultdict(list)
for i, (y, l, r) in enumerate(runs):
    by_row[y].append((l, r, i))
overlap = touch = gap1 = separated = 0
examples = []
for y in sorted(by_row):
    row = sorted(by_row[y])
    for a, b in zip(row, row[1:]):
        la, ra, ia = a; lb, rb, ib = b
        if lb < ra:
            overlap += 1
            if len(examples) < 8: examples.append(("OVERLAP", y, (la, ra, ia), (lb, rb, ib), ra - lb))
        elif lb == ra:
            touch += 1
        elif lb == ra + 1:
            gap1 += 1
        else:
            separated += 1
print(f"same-row neighboring pairs: overlap={overlap} boundary-touch={touch} "
      f"one-bg-gap={gap1} far={separated}")
for e in examples: print(e)

# How many distinct foreground pixels per row after union of catalog intervals?
total_cells = 0
for y in sorted(by_row):
    iv = sorted((l, r) for l, r, _ in by_row[y])
    merged = []
    for l, r in iv:
        if merged and l <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], r)
        else:
            merged.append([l, r])
    total_cells += sum(r - l for l, r in merged)
print("merged foreground cells across all rows (version-0 geometry):", total_cells)
print("sum run lengths:", sum(r - l for _, l, r in runs))
