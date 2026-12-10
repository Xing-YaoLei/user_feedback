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

    vals = [
        (rng.randrange(-32768, 32768), rng.randrange(-32768, 32768)) for _ in range(24)
    ]
    note = b"odd"
    body = (
        b"WAVE"
        + b"JUNK"
        + struct.pack("<I", len(note))
        + note
        + b"\x00"
        + b"data"
        + struct.pack("<I", len(vals) * 4)
    )
    add(b"RIFF" + struct.pack("<I", len(body) + len(vals) * 4) + body)
    for i, (l, r) in enumerate(vals):
        add(struct.pack("<hh", l, r), [i, l, r])
    return parts


if __name__ == "__main__":
    for raw, events in fixture(13):
        print(raw.hex(), events)
