"""扩展负载。打印单题的扩展输入，支持普通、对照与规模回放。"""
import argparse
import json
import random
import sys


def make(n, kind, seed=29):
    rng = random.Random(seed)
    big = kind == "load"
    alt = kind == "contrast"
    if n == 1:
        def bar(tag, flag, pitch=48):
            return (f'<bar id="{tag}" ticks="4"><n v="甲" p="60" d="4" t="{flag}"/>'
                    f'<back d="4"/><n v="乙" p="{pitch}" d="4"/></bar>')
        body = ''.join(bar(f'b{i}', 'continue', 45+i%9) for i in range(3200 if big else 1))
        repeat = 3 if big else (2 if alt else 1)
        return ('<score><repeat n="2"><when pass="1">'+bar('a','start')+'</when>'
                + f'<repeat n="{repeat}">'+body+'</repeat><when pass="2">'
                +bar('z','stop')+'</when></repeat></score>')
    if n == 2:
        if not big:
            return dict(weights=[[0,1,0],[1,0,0],[0,0,1]], target=[1,2], cuts=[0,1,1,3],
                        edits=[[2,[1,0,0] if alt else [0,0,1],1],[2,[0,0,1],2]])
        return dict(weights=[[rng.randint(1,8) for _ in range(4)] for _ in range(4096)],
                    target=[1,2,1],cuts=[0,1100,1960,2100,4096],
                    edits=[[rng.randrange(4096),[rng.randint(1,9) for _ in range(4)],rng.randrange(4096)] for _ in range(256)])
    if n == 3:
        if not big:
            rows=[[2,9,"open",[[1,3],[-1,1 if alt else 0]]],[4,8,"time",[]],
                  [3,7,"open",[[2,1]]]]
            return dict(rows=rows,gamma=0.5,queries=[[0,1],[0,2],[0,11],[2,41]])
        rows=[]
        for i in range(72):
            if i in (14,34,67):
                typ="time" if i!=34 else "done";edges=[]
            elif i>=68:
                typ="open";edges=[[68+(i-67)%4,1]]
            elif i<40:
                typ="open";edges=[[(i+1)%40,1],[(i+3)%40,2],[(i+7)%40,3]]
            else:
                typ="open";edges=[[(i-39)%32+40,1],[67,6]]
                if i==59:edges.append([-1,1])
            rows.append([rng.randrange(-8,10),rng.randrange(-6,10),typ,edges])
        hs=[1,2,23,257,1009,32768,65537,1000000]
        return dict(rows=rows,gamma=1.,queries=[[rng.randrange(72),rng.choice(hs)] for _ in range(10000)])
    if n == 4:
        if not big:
            return dict(rows=[[0,0,1,1],[1,0,1,0],[1 if alt else 0,1,3,0],[2,3,5,1],[3,3,5,0]],
                        queries=[[0,1],[0,3],[3,5]],sites=list(range(4)))
        rows=[]
        for i in range(48000):
            k = rng.randrange(80); p=i%5; start=1200*p+rng.randrange(650)
            rows.append([k,start,start+rng.randrange(1,490),rng.randrange(2)])
        rows.extend([[79,6200,6250,0],[78,6250,6270,1]])
        qs=[]
        for i in range(2400):
            a=rng.randrange(0,6200);qs.append([a,a+rng.randrange(1,830)])
        qs.extend([[6200,6250],[6250,6270]])
        return dict(rows=rows,queries=qs,sites=list(range(80)))
    if n == 5:
        if not big:
            x=[4,3,-2,1,-1,2];y=[1,1,3,1,1,-2]
            if alt:y[0],y[2]=y[2],y[0]
            return dict(rows=[[str(i),a,b] for i,(a,b) in enumerate(zip(x,y))],k=3,gate=[3,20])
        rows=[]
        for i in range(32):
            a,b=[rng.randrange(-999999999,1000000000) for _ in range(2)]
            if i in (5,11):a=b=0
            dx,dy=rng.randrange(-2000000,2000000),rng.randrange(-2000000,2000000)
            rows.extend([[str(i),dx,dy],[str(i),a-dx,b-dy]])
        rng.shuffle(rows)
        return dict(rows=rows,k=16,gate=[1,8])
    if n == 6:
        if not big:
            return dict(cost=[1,9 if alt else 1,1,1],caps=[2,3,2,2,2,2,2,3,3,2,2,3],
                        groups=[[3],[1,0],[2],[1,2],[3,0],[1],[2],[3],[3],[3],[1,2],[3]])
        cost=[rng.randint(1,90) for _ in range(280)]
        caps=[];groups=[]
        for i in range(2200):
            cap=[16,12,8,14,10][(i//53)%5];caps.append(cap)
            groups.append(sorted(rng.sample(range(280),rng.randint(1,4))))
        return dict(cost=cost,caps=caps,groups=groups)
    if n == 7:
        if not big:
            return dict(width=6,runs=[[0,0,2],[0,3,5],[1,1,4],[2,0,1],[2,3,4],[1,5,6]],
                        on=list(range(6)),versions=[[0,2,0],[0,3,0],[1 if alt else 0,3,0]])
        rs=[]
        for y in range(80):
            for j in range(40):
                start=j*8+((y%3) if j%2 else (y%4))
                rs.append([y,start,start+4+j%3])
        on=[i for i in range(len(rs)) if i%11!=3]
        vs=[]
        for i in range(1,6801):
            parent=i-1 if i%7 else rng.randrange(max(0,i-400),i)
            vs.append([parent,rng.randrange(len(rs)),rng.randrange(len(rs))])
        return dict(width=324,runs=rs,on=on,versions=vs)
    if n == 8:
        def put(i,rev,ds): return {"put":i,"rev":rev,"uses":ds}
        def fence():return {"commit":True}
        if not big:
            rows=[put("a",1,[]),put("b",1,["a"]),put("c",1,["b"]),fence(),
                  put("b",2,["a"])]
            if alt:rows.append(fence())
            rows.extend([put("b",1,["a"]),fence(),put("a",3,["c","lost"])])
        else:
            rows=[]
            for i in range(4200):
                rows.append(put(f"p{i:04}",1,[f"p{i-1:04}"] if i%14 else []))
            rows.append(fence())
            for i in range(1400):
                k=rng.randrange(4200);v=f"p{k:04}"
                deps=[f"p{k-1:04}"] if k%14 else []
                if i%19==0:deps+=[v,'absent']
                change={"drop":v} if i%37==11 else put(v,i+2,deps)
                rows.extend([change,fence()])
        return ''.join(json.dumps(r,separators=(',',':'))+'\n' for r in rows)
    if n == 9:
        if not big:
            matrix=[[4,4,0],[4,4,0],[0,0,2]]
            if alt:matrix[0][0]+=1;matrix[0][1]-=1
            rows=[[i,j] for i,row in enumerate(matrix) for j,c in enumerate(row) for _ in range(c)]
            return dict(k=3,rows=[[v*3+1,*ij] for v,ij in enumerate(rows)],focus=[0,1])
        k=80;rows=[]
        for i in range(k):
            for j in range(k):
                c=430 if j in (i,(i+1)%k) else (3 if (j*7+i)%13==0 else 0)
                for _ in range(c):rows.append([len(rows)*5+1,i,j])
        rng.shuffle(rows)
        return dict(k=k,rows=rows,focus=[0,1])
    if n == 10:
        if not big:
            return dict(word=[1,2],gaps=[[1,5]],budget=2,
                        docs=[[[1,7],[2,2],[1,2],[2,7]],[[1,3],[2,4 if alt else 0]]])
        docs=[]
        for _ in range(10):
            docs.append([[rng.randrange(5),rng.randrange(-50,71)] for _ in range(6000)])
        return dict(word=[1,1,3,0,1],gaps=[[1,90],[2,220],[1,70],[4,125]],budget=12,docs=docs)
    raise ValueError(n)


if __name__ == "__main__":
    ap=argparse.ArgumentParser()
    ap.add_argument('case',type=int,choices=range(1,11))
    ap.add_argument('kind',choices=['ordinary','contrast','load'])
    ap.add_argument('--seed',type=int,default=29)
    args=ap.parse_args()
    x=make(args.case,args.kind,args.seed)
    sys.stdout.write(x if isinstance(x,str) else json.dumps(x,ensure_ascii=False,separators=(',',':'))+'\n')

