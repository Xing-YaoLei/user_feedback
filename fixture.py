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

    for i in range(14):
        add(b"\x1e")
        v = {"no": i, "txt": sample(i)}
        if i % 4 == 1:
            add(b'{"half":')
            add(b"\x1e", ["aborted", i])
            add(
                json.dumps(v, ensure_ascii=False, indent=1).encode() + b"\n",
                ["item", v],
            )
        else:
            add(
                json.dumps(v, ensure_ascii=False, indent=1).encode() + b"\n",
                ["item", v],
            )
    return parts


if __name__ == "__main__":
    for raw, events in fixture(13):
        print(raw.hex(), events)
