import argparse
from itertools import combinations, permutations
import json
from xml.etree import ElementTree
from rounds import make
from replay import frame_preview,interval_preview


def preview(n,x):
    if n==1:
        return {"written_bars":[e.get("id") for e in ElementTree.fromstring(x).iter("bar")]}
    if n==2:
        rows=list(x["weights"]);out=[]
        for i,w,q in x["edits"]:
            rows[i]=w
            out.append(frame_preview(dict(weights=rows,cuts=[0,len(rows)],target=x["target"])))
        return {"sentence_probabilities":out}
    if n==3:
        out=[]
        for start,h in x["queries"]:
            i=start;val=0;disc=1.
            for t in range(h):
                r,v,kind,edges=x["rows"][i];val+=disc*r;disc*=x["gamma"]
                if t+1==h or kind!="open":
                    if kind!="done":val+=disc*v
                    break
                i=max(edges,key=lambda z:z[1])[0]
                if i<0:break
            out.append(val)
        return {"displayed_targets":out}
    if n==4:
        return {"pooled_intervals":interval_preview(dict(rows=[r[1:] for r in x["rows"]],queries=x["queries"]))}
    if n==5:
        groups={}
        for k,a,b in x["rows"]:
            v=groups.setdefault(k,[0,0]);v[0]+=a;v[1]+=b
        g=list(groups.values());obs=list(map(abs,map(sum,zip(*g))))
        cnt=[0,0];total=0
        for subset in combinations(range(len(g)),x["k"]):
            total+=1
            for j in (0,1):
                cnt[j]+=abs(sum((-1 if i in subset else 1)*v[j] for i,v in enumerate(g)))>=obs[j]
        return {"marginal_counts":cnt,"arrangements":total}
    if n==6:
        states={frozenset():(0,0)}
        for cap,grp in zip(x["caps"],x["groups"]):
            g=set(grp);dst={}
            for old,(loads,price) in states.items():
                opt=old-g;new=g-old
                val=loads+len(new),price+sum(x["cost"][p] for p in new)
                for k in range(min(cap-len(g),len(opt))+1):
                    for keep in combinations(opt,k):
                        key=frozenset(g|set(keep));dst[key]=min(val,dst.get(key,(float("inf"),)*2))
            states=dst
        loads,fee=min(states.values());return {"fewest_loads":loads,"fee_at_that_load_count":fee}
    if n==7:
        on=set(x["on"]);cnt=[]
        for parent,t,p in x["versions"]:on.symmetric_difference_update([t]);cnt.append(len(on))
        return {"active_run_counts":cnt}
    if n==8:
        defs={};staged={};out=[]
        for line in x.splitlines():
            o=json.loads(line)
            if "commit" in o:
                for k,v in staged.items():
                    if v is None:defs.pop(k,None)
                    else:defs[k]=v
                staged={};ready=set()
                while True:
                    more={k for k,v in defs.items() if set(v)<=ready}-ready
                    if not more:break
                    ready.update(more)
                out.append(sorted(ready))
            elif "drop" in o:staged[o["drop"]]=None
            else:staged[o["put"]]=o["uses"]
        return {"ready_at_each_commit":out}
    if n==9:
        rows=x["rows"]
        def value(p):return sum(p[a]==b for _,a,b in rows)
        one=max(permutations(range(x["k"])),key=value)
        return {"one_naming":one,"kept":value(one)}
    if n==10:
        hits=[]
        for j,doc in enumerate(x["docs"]):
            for i in range(len(doc)):
                possible=[v for v in combinations(range(i,len(doc)),len(x["word"]))
                          if v[0]==i and [doc[p][0] for p in v]==x["word"]
                          and all(lo<=b-a<=hi for a,b,(lo,hi) in zip(v,v[1:],x["gaps"]))]
                if possible:
                    ps=min(possible,key=lambda v:(v[-1],v))
                    hits.append((j,ps[0],ps[-1],sum(doc[p][1] for p in ps)))
        best=0
        for k in range(1,min(x["budget"],len(hits))+1):
            for v in combinations(hits,k):
                if all(d!=e or b<c or f<a for (d,a,b,_),(e,c,f,_) in combinations(v,2)):
                    best=max(best,sum(a[3] for a in v))
        return {"score_from_earliest_ends":best}


if __name__=="__main__":
    ap=argparse.ArgumentParser()
    ap.add_argument("case",type=int,choices=range(1,11))
    ap.add_argument("kind",choices=["ordinary","contrast"])
    args=ap.parse_args()
    print(json.dumps(preview(args.case,make(args.case,args.kind)),ensure_ascii=False))

