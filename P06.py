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

def forward_labels(rng,n):
    p=Pack()
    for e in range(n):
        label=rng.choice(['风','cold','雨'])
        p.add(f'R {e*4} b\n');p.add(f'R {e*4+1} a\n');p.add(f'R {e*4+2} a\n')
        p.add(f'D a {label}\n',['resolved',e*4+1,label],['resolved',e*4+2,label])
        p.add(f'R {e*4+3} a\n',['resolved',e*4+3,label])
        p.add('END\n',['missing',e*4])

    return p

if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("records", type=int, nargs="?", default=4)
    cli.add_argument("seed", type=int, nargs="?", default=17)
    args = cli.parse_args()
    example = forward_labels(random.Random(args.seed), args.records)
    print(json.dumps({"wire_base64": base64.b64encode(example.data).decode("ascii"),
                      "events": example.events},
                     ensure_ascii=False))
