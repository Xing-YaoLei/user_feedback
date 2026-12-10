import json, struct, base64, zlib, gzip, random, io, csv
from xml.sax.saxutils import escape


def line(v):
    return json.dumps(v, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"


def vi(n):
    o = b""
    while n >= 128:
        o += bytes([n & 127 | 128])
        n >>= 7
    return o + bytes([n])


def fixture(seed=13):
    rng = random.Random(seed)
    parts = []

    def add(raw, *events):
        parts.append((raw, list(events)))

    def sample(i):
        return ["蓝\n光", "Café", "🌿<&", '引号"'][i % 4] + str(rng.randrange(10000))

    last = ""
    for i in range(11):
        eol = b"\r\n" if i % 2 else b"\n"
        add(b":heartbeat" + eol)
        if i % 3 != 1:
            last = str(seed + i)
            add(b"id: " + last.encode() + eol)
        text = sample(i).replace("\n", " ")
        add(b"data: " + text.encode() + eol)
        add(b"data: tail" + eol)
        add(eol, [last, text + "\ntail"])
    return parts


if __name__ == "__main__":
    for raw, events in fixture(13):
        print(raw.hex(), events)
