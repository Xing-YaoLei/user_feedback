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

    add(b'<root xmlns:t="urn:outer">')
    for i in range(12):
        v = sample(i)
        nested = i % 2 == 1
        ns = "urn:inner" if nested else "urn:outer"
        if nested:
            add(b'<group xmlns:t="urn:inner">')
        add(("<t:v>" + escape(v) + "</t:v>").encode(), [ns, v])
        if nested:
            add(b"</group>")
    add(b"</root>")
    return parts


if __name__ == "__main__":
    for raw, events in fixture(13):
        print(raw.hex(), events)
