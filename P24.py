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

def decimal_tokens(rng,n):
    import decimal
    p=Pack()
    options=['0','-0','1.10e-100','4e+209','9.00','-0.000e7','-53.000e-7','6.25E-9','1e+','.']
    from decimal import Decimal
    for i in range(n):
        for _ in range(7):
            token=rng.choice(options)
            try:
                d=Decimal(token).as_tuple();row=['decimal',d.sign,''.join(map(str,d.digits)),d.exponent]
            except decimal.InvalidOperation:
                row=['bad',token]
            p.add(token+rng.choice(' \t'),row)
        p.add('\n',['line'])

    return p

if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("records", type=int, nargs="?", default=4)
    cli.add_argument("seed", type=int, nargs="?", default=17)
    args = cli.parse_args()
    example = decimal_tokens(random.Random(args.seed), args.records)
    print(json.dumps({"wire_base64": base64.b64encode(example.data).decode("ascii"),
                      "events": example.events},
                     ensure_ascii=False))
