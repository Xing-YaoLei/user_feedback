"""读取样本并回放外部预览入口。原生三项另见 native.cpp。"""
import argparse
import collections
import itertools
import json
import math
import sys
import xml.etree.ElementTree as ET
from fractions import Fraction

from samples import sample


def render_score(s):
    result = []
    start = 0
    for bar in ET.fromstring(s):
        cursor = start
        for el in bar.findall("n"):
            p, d = int(el.get("p")), int(el.get("d"))
            result.append([el.get("v"), p, cursor, d])
            cursor += d
        start += int(bar.get("ticks"))
    return result


def frame_preview(data):
    rows, cuts, target = data["weights"], data["cuts"], data["target"]
    prob = 0
    for seq in itertools.product(range(len(rows[0])), repeat=len(rows)):
        got = []
        for start, end in zip(cuts, cuts[1:]):
            prev = None
            for t in seq[start:end]:
                if t != prev and t:
                    got.append(t)
                prev = t
        if got == target:
            prob += math.prod(row[t]/sum(row) for row,t in zip(rows,seq))
    return prob


def returns_preview(data):
    rows = {(ep,t):(r,v,kind,new) for ep,t,r,v,kind,new in data["rows"]}
    out = {}
    for ep,t in rows:
        total = 0
        for k in range(data["h"]):
            rec = rows.get((ep,t+k))
            if rec is None:
                total = None
                break
            r,v,kind,new = rec
            total += data["gamma"]**k*r
            if kind != "open" or k+1 == data["h"]:
                if kind != "done":
                    total += data["gamma"]**(k+1)*(new if kind=="time" else v)
                break
        out[f"{ep}/{t}"] = total
    return out


def interval_preview(data):
    out = []
    for a,b in data["queries"]:
        p = Fraction(1)
        times = sorted({t for _,t,ok in data["rows"] if ok and a<t<=b})
        for t in times:
            at_risk = sum(l<t<=e for l,e,_ in data["rows"])
            d = sum(e==t and ok for _,e,ok in data["rows"])
            if at_risk:
                p *= Fraction(at_risk-d,at_risk)
        out.append(str(p))
    return out


def swaps_preview(data):
    ds = [val for _,val in data["rows"]]
    count = sum(abs(sum(s*v for s,v in zip(signs,ds)))>=abs(sum(ds))
                for signs in itertools.product((-1,1),repeat=len(ds)))
    return str(Fraction(count,2**len(ds)))


def graph_preview(data):
    ready = set()
    for line in data.splitlines():
        o = json.loads(line)
        if set(o["uses"]) <= ready:
            ready.add(o["id"])
    return sorted(ready)


def partition_preview(data):
    a = collections.Counter(x for _,x,_ in data)
    b = collections.Counter(y for _,_,y in data)
    return sorted(a.values()) == sorted(b.values())


PREVIEWS = {1:render_score, 2:frame_preview, 3:returns_preview, 4:interval_preview,
            5:swaps_preview, 8:graph_preview, 9:partition_preview}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("case",type=int,choices=sorted(PREVIEWS))
    ap.add_argument("kind",choices=["ordinary","contrast"])
    ap.add_argument("--seed",type=int,default=29)
    args=ap.parse_args()
    print(json.dumps(PREVIEWS[args.case](sample(args.case,args.kind,args.seed)),ensure_ascii=False))

