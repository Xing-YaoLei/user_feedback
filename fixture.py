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

    offset = 0
    for i in range(19):
        raw = (b'{"v":!}' if i % 5 == 2 else line({"v": sample(i)}).rstrip(b"\n")) + (
            b"\r\n" if i % 2 else b"\n"
        )
        event = (
            ["error", offset] if i % 5 == 2 else ["value", offset, json.loads(raw)["v"]]
        )
        add(raw, event)
        offset += len(raw)
    add(b" \t\n")
    return parts


if __name__ == "__main__":
    for raw, events in fixture(13):
        print(raw.hex(), events)
