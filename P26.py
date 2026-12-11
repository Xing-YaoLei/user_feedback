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

def watermarks(rng,n):
    p=Pack()
    for i in range(n):
        off=i*100
        v0,v1,v2=(rng.randrange(90) for _ in range(3))
        p.add(f'E 0 {off+8} {v0}\n')
        p.add(f'E 1 {off+4} {v1}\n')
        p.add(f'W 0 {off+11}\n');p.add(f'W 1 {off+9}\n',['final',off+4,1,v1],['final',off+8,0,v0])
        p.add(f'E 0 {off+20} {v2}\n')
        p.add(f'W 1 {off+33}\n');p.add(f'W 0 {off+25}\n',['final',off+20,0,v2])

    return p

if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("records", type=int, nargs="?", default=4)
    cli.add_argument("seed", type=int, nargs="?", default=17)
    args = cli.parse_args()
    example = watermarks(random.Random(args.seed), args.records)
    print(json.dumps({"wire_base64": base64.b64encode(example.data).decode("ascii"),
                      "events": example.events},
                     ensure_ascii=False))
