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

def mixed_endian(rng,n):
    p=Pack()
    for i in range(n):
        flag=i%4; width=2+2*(flag%2); count=0 if i%7==3 else 7
        p.add(bytes([flag,count]))
        for k in range(count):
            val=rng.randint(-(2**(8*width-1)-1),2**(8*width-1)-1)
            p.add(val.to_bytes(width,['little','big'][flag//2],signed=True),['sample',val])

    return p

if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("records", type=int, nargs="?", default=4)
    cli.add_argument("seed", type=int, nargs="?", default=17)
    args = cli.parse_args()
    example = mixed_endian(random.Random(args.seed), args.records)
    print(json.dumps({"wire_base64": base64.b64encode(example.data).decode("ascii"),
                      "events": example.events},
                     ensure_ascii=False))
