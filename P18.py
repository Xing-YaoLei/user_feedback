import argparse
import base64
import json
import random
import re

class Pack:
    def __init__(self):
        self.data=bytearray(); self.events=[]
    def add(self, data, *events):
        if isinstance(data,str):data=data.encode()
        self.data.extend(data)
        self.events.extend([len(self.data),e] for e in events)
    def many(self, text, events):
        self.add(text,*events)

def vint(x):
    b=bytearray()
    while x>=128:b.append((x&127)|128);x>>=7
    b.append(x);return bytes(b)

def sparse_column(rng,n):
    p=Pack()
    for _ in range(n):
        count=rng.randrange(7,29)
        flags=[rng.randrange(3)>0 for _ in range(count)]
        value=bytes(sum(1<<(j%8) for j in range(i*8,min(count,(i+1)*8)) if flags[j])
                    for i in range((count+7)//8))
        start=[]
        for i,z in enumerate(flags):
            if z:break
            start.append(['cell',i,None])
        p.add(bytes([count])+value,*start)
        for j,use in enumerate(flags):
            if not use:continue
            val=rng.randrange(0,600)
            events=[['cell',j,val]]
            k=j+1
            while k<count and not flags[k]:events.append(['cell',k,None]);k+=1
            p.add(vint(val),*events)

    return p

if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("records", type=int, nargs="?", default=4)
    cli.add_argument("seed", type=int, nargs="?", default=17)
    args = cli.parse_args()
    example = sparse_column(random.Random(args.seed), args.records)
    print(json.dumps({"wire_base64": base64.b64encode(example.data).decode("ascii"),
                      "events": example.events},
                     ensure_ascii=False))
