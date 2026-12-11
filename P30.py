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

def immutable_edits(rng,n):
    p=Pack();base=[(i*13)%97 for i in range(100000)];at=0
    for i in range(n):
        k=rng.randrange(1,190);q=rng.randrange(1,53);v=rng.randrange(980)
        p.many(b'K'+vint(k),[['token',x] for x in base[at:at+k]]);at+=k
        p.add(b'D'+vint(q),['cursor',at+q]);at+=q
        p.add(b'I'+vint(v),['token',v])
        p.add(b'P',['checkpoint',at])

    return p

if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("records", type=int, nargs="?", default=4)
    cli.add_argument("seed", type=int, nargs="?", default=17)
    args = cli.parse_args()
    example = immutable_edits(random.Random(args.seed), args.records)
    print(json.dumps({"wire_base64": base64.b64encode(example.data).decode("ascii"),
                      "events": example.events},
                     ensure_ascii=False))
