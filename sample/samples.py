"""离线样本。每个编号都可独立生成，输入只使用 Python 标准库。"""
import argparse
import json
import random
import sys


def sample(n, kind, seed):
    r = random.Random(seed)
    load = kind == "load"
    alt = kind == "contrast"
    if n == 1:
        bar = '<bar ticks="8"><n v="a" p="61" d="4"/><n v="a" p="60" d="4" t="start"/><back d="8"/><n v="b" p="48" d="8"/></bar>'
        following = '<bar ticks="8"><n v="a" p="60" d="4" t="stop"/><n v="a" p="62" d="4"/></bar>'
        plain = '<bar ticks="8"><n v="a" p="60" d="4"/><n v="a" p="61" d="4"/></bar>'
        bars = (bar + following) * 8000 if load else (bar + following if alt else plain + following.replace(' t="stop"', ''))
        return "<score>" + bars + "</score>"
    if n == 2:
        if load:
            rows = [[r.randint(1, 9) for _ in range(8)] for _ in range(96)]
            return dict(weights=rows, target=[1, 2, 2, 4, 3, 7, 3, 6, 5, 1, 7, 2], cuts=[0, 23, 23, 57, 96])
        return dict(weights=[[1, 3, 0], [0, 4, 1], [2, 1, 0], [0, 0, 4]],
                    target=[1, 2], cuts=[0, 1, 4] if alt else [0, 4])
    if n == 3:
        if not load:
            rows = [[7, 0, 2, 10, "open", 90], [7, 1, 4, 8, "time" if alt else "done", 90],
                    [8, 0, 9, 16, "open", 70], [8, 2, 1, 7, "open", 70]]
            return dict(h=3, gamma=0.5, rows=list(reversed(rows)))
        rows = []
        for ep in range(96):
            for t in range(512):
                if ep % 7 == 0 and t == 317:
                    continue
                end = ("time" if ep % 2 else "done") if t == 511 else "open"
                rows.append([ep, t, r.randrange(-12, 13), r.randrange(-10, 11), end, 80])
        r.shuffle(rows)
        return dict(h=192, gamma=0.99, rows=rows)
    if n == 4:
        if not load:
            return dict(rows=[[0, 2, 1], [0, 2, 0], [2 if alt else 3, 4, 0], [6, 8, 1]],
                        queries=[[0, 2], [1, 3], [3, 7], [6, 8]])
        rows = []
        for i in range(48000):
            period = i % 6
            left = 4096 * period + r.randrange(800)
            rows.append([left, left + r.randrange(1, 2100), r.randrange(2)])
        queries = []
        for j in range(5000):
            a = r.randrange(0, 22800)
            queries.append([a, a + r.randrange(1, 2500)])
        return dict(rows=rows, queries=queries)
    if n == 5:
        if not load:
            return dict(rows=[["a", 2], ["a" if alt else "b", 2], ["c", 1], ["d", 1]], gate=[1, 6])
        rows = []
        for i in range(34):
            total = r.randrange(100_000_000, 999_999_999) * (-1 if i % 3 == 0 else 1)
            part = r.randrange(-90_000_000, 90_000_001)
            rows.extend([[str(i), part], [str(i), total - part]])
        rows.extend([["z", 7], ["z", -7]])
        r.shuffle(rows)
        return dict(rows=rows, gate=[1, 20])
    if n == 6:
        if load:
            groups = [sorted(r.sample(range(1, 1401), 4)) for _ in range(44000)]
            cap = 384
        else:
            cap = 2
            groups = [[1], [2], [1], [3], [1 if not alt else 2], [3]]
        return "\n".join([f"{cap} {len(groups)}"] + [" ".join(map(str, [len(g), *g])) for g in groups]) + "\n"
    if n == 7:
        if not load:
            h, w, mode = 3, 6, 8 if alt else 4
            rows = [[(0, 1), (3, 4)], [(1, 3)], [(4, 6)]]
        else:
            h, w, mode = 4096, 8192, 8
            rows = []
            for y in range(h):
                row = []
                for band in range(32):
                    if (y + 11 * band) % 61 != 0:
                        a = 256 * band + ((y // 3 + band) % 37)
                        row.append((a, a + 1 + (band * 5 + y) % 39))
                rows.append(row)
        return "\n".join([f"{h} {w} {mode}"] + [" ".join(map(str,[len(row), *(v for ab in row for v in ab)])) for row in rows]) + "\n"
    if n == 8:
        if load:
            rows = [{"id": f"n{i:05}", "uses": [f"n{i-1:05}"] if i else []} for i in range(6200)]
            rows.reverse()
            rows.extend([{"id": "c1", "uses": ["c2"]}, {"id": "c2", "uses": ["c1", "absent"]},
                         {"id": "tail", "uses": ["c1"]}])
        else:
            rows = [{"id": "mix", "uses": ["p", "q"]}, {"id": "p", "uses": ["root"]},
                    {"id": "q", "uses": ["root"]}, {"id": "root", "uses": []}]
            if not alt:
                rows = [rows[3], rows[1], rows[2], rows[0]]
        return "".join(json.dumps(o, separators=(",", ":")) + "\n" for o in rows)
    if n == 9:
        if not load:
            return [[100, 4, 6], [2, 4, 1 if alt else 6], [7, 8, 6 if alt else 1], [9, 8, 1]]
        rows = []
        for i in range(120000):
            old = r.randrange(48) if i < 113000 else 70 + i // 17
            new = old * 7 + 3
            if i % 131 == 0:
                new = 3
            if i % 97 == 0:
                new += 1
            rows.append([3*i+2, old, new])
        r.shuffle(rows)
        return rows
    if n == 10:
        if load:
            docs = []
            for j in range(96):
                s = [1 if r.randrange(12) > 1 else 2 for _ in range(1400)]
                for pos in range(5+j%11, len(s), 83):
                    s[pos] = 3
                docs.append(s)
            pat, gaps = [1, 1, 2, 1, 1, 3], [[1, 1024]] * 4 + [[2, 4]]
        else:
            docs = [[1, 2, 0, 2, 0, 3], [1, 2], [3]]
            pat, gaps = [1, 2, 3], [[1, 3], [1, 2 if alt else 4]]
        out = [f"{len(docs)} {len(pat)}", " ".join(map(str,pat))]
        out.extend(f"{a} {b}" for a,b in gaps)
        out.extend(" ".join(map(str,[len(doc),*doc])) for doc in docs)
        return "\n".join(out) + "\n"
    raise ValueError("题号应在1至10之间")


def emit(obj):
    return obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n"


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("case", type=int, choices=range(1, 11))
    ap.add_argument("kind", choices=["ordinary", "contrast", "load"])
    ap.add_argument("--seed", type=int, default=29)
    args = ap.parse_args()
    sys.stdout.write(emit(sample(args.case, args.kind, args.seed)))

