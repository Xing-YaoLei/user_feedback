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

def revision_dict(rng,n):
    p=Pack();committed={}
    for i in range(n):
        v='a'+str(rng.randrange(1000))
        p.add(f'S x old{i}\n');p.add(f'S x {v}\n');p.add(f'S y gone{i}\n')
        p.add('D y\n')
        if i%6==0:p.add('CANCEL\n');continue
        p.add(f'S z {i}\n');committed.update(x=v,z=str(i));committed.pop('y',None)
        p.add(f'COMMIT {i}\n',['snapshot',i,sorted([k,v] for k,v in committed.items())])

    return p

if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("records", type=int, nargs="?", default=4)
    cli.add_argument("seed", type=int, nargs="?", default=17)
    args = cli.parse_args()
    example = revision_dict(random.Random(args.seed), args.records)
    print(json.dumps({"wire_base64": base64.b64encode(example.data).decode("ascii"),
                      "events": example.events},
                     ensure_ascii=False))
