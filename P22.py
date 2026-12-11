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

def receipt_rows(rng,n):
    p=Pack()
    for i in range(n):
        p.add(f'R {i} P\n')
        seq=['A','E','P'] if i%3 else ['E','A','P']
        p.add(f'R {i} {seq[0]}\n',['terminal',i,seq[0]])
        for state in seq[1:]:p.add(f'R {i} {state}\n')
        if i%2==1:
            p.add(f'F {i-1}\n',['floor',i-1])
            p.add(f'R {i-1} A\n')

    return p

if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("records", type=int, nargs="?", default=4)
    cli.add_argument("seed", type=int, nargs="?", default=17)
    args = cli.parse_args()
    example = receipt_rows(random.Random(args.seed), args.records)
    print(json.dumps({"wire_base64": base64.b64encode(example.data).decode("ascii"),
                      "events": example.events},
                     ensure_ascii=False))
