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

def form_scalars(rng,n):
    p=Pack()
    for i in range(n):
        key='k'+str(i);p.add(key+'=',['key',key])
        for _ in range(3+rng.randrange(4)):
            token,value=rng.choice([('%2B','+'),('+',' '),('%E6%BC%A2','漢'),('%26','&'),('a','a'),('%3D','=')])
            p.add(token,['scalar',value])
        p.add('&',['end'])

    return p

if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("records", type=int, nargs="?", default=4)
    cli.add_argument("seed", type=int, nargs="?", default=17)
    args = cli.parse_args()
    example = form_scalars(random.Random(args.seed), args.records)
    print(json.dumps({"wire_base64": base64.b64encode(example.data).decode("ascii"),
                      "events": example.events},
                     ensure_ascii=False))
