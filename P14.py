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

def utf8_offsets(rng,n):
    p=Pack();pos=0
    for i in range(n*5):
        text=rng.choice(['a','车','😀','b'])
        if i%4==2:
            p.add(b'\xe3\x80')
            p.add(b'!', ['bad',pos,pos+2],['char','!',pos+2,pos+3]);pos+=3
        else:
            value=text.encode();p.add(value,['char',text,pos,pos+len(value)]);pos+=len(value)

    return p

if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("records", type=int, nargs="?", default=4)
    cli.add_argument("seed", type=int, nargs="?", default=17)
    args = cli.parse_args()
    example = utf8_offsets(random.Random(args.seed), args.records)
    print(json.dumps({"wire_base64": base64.b64encode(example.data).decode("ascii"),
                      "events": example.events},
                     ensure_ascii=False))
