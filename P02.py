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

def cbor_events(rng,n):
    p=Pack()
    for _ in range(n):
        p.add(b'\x9f',['enter'])
        for j in range(3+rng.randrange(4)):
            if j==1:p.add(b'\x9f',['enter'])
            value=rng.choice([rng.randrange(23),rng.randrange(30,255),rng.randrange(256,30000)])
            raw=bytes([value]) if value<24 else (b'\x18'+bytes([value]) if value<256 else b'\x19'+value.to_bytes(2,'big'))
            p.add(raw,['uint',value])
            if j==2:p.add(b'\xff',['leave'])
        p.add(b'\xff',['leave'])

    return p

if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("records", type=int, nargs="?", default=4)
    cli.add_argument("seed", type=int, nargs="?", default=17)
    args = cli.parse_args()
    example = cbor_events(random.Random(args.seed), args.records)
    print(json.dumps({"wire_base64": base64.b64encode(example.data).decode("ascii"),
                      "events": example.events},
                     ensure_ascii=False))
