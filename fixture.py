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

    for i in range(9):
        anchor = rng.randrange(1000)
        vals = [1, -2, 150, -80, i]
        payload = [vi(2 * v if v >= 0 else -2 * v - 1) for v in vals]
        add(bytes([i]) + struct.pack("<i", anchor) + vi(sum(map(len, payload))))
        for raw, v in zip(payload, vals):
            anchor += v
            add(raw, [i, anchor])
    return parts


if __name__ == "__main__":
    for raw, events in fixture(13):
        print(raw.hex(), events)
