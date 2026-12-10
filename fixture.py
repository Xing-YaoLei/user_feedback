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

    stops = ["<END>", "<END>T", "<E>"]
    for i in range(13):
        add(("问" + str(i) + "🌿").encode())
        mode = i % 3
        if mode == 0:
            add(b"<END>")
            add(b"!", ["stop", "<END>"])
        elif mode == 1:
            add(b"<END>T", ["stop", "<END>T"])
        else:
            add(b"<E>", ["stop", "<E>"])
    return parts


if __name__ == "__main__":
    for raw, events in fixture(13):
        print(raw.hex(), events)
