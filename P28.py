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

def aligned_records(rng,n):
    p=Pack()
    for i in range(n):
        nbytes=rng.randrange(16,75);name=f'{i:08d}'
        payload=bytes([0]*16)+bytes(rng.randrange(256) for _ in range(nbytes-16))
        header=b'A'+nbytes.to_bytes(3,'big')+name.encode()+b' '*4
        p.add(header,['entry',name,nbytes]);p.add(payload,['complete',name,sum(payload)])
        p.add(b'\0'*((-nbytes)%16))
    p.add(b'\0'*16,['end'])

    return p

if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("records", type=int, nargs="?", default=4)
    cli.add_argument("seed", type=int, nargs="?", default=17)
    args = cli.parse_args()
    example = aligned_records(random.Random(args.seed), args.records)
    print(json.dumps({"wire_base64": base64.b64encode(example.data).decode("ascii"),
                      "events": example.events},
                     ensure_ascii=False))
