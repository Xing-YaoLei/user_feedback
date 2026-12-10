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

    import binascii

    add(b"<audio>")
    for i in range(13):
        raw = rng.randbytes(33 + i)
        s = base64.b64encode(raw)
        add(('<clip id="' + str(i) + '">').encode())
        add(s[:9] + b" \n" + s[9:])
        add(b"</clip>", [str(i), len(raw), binascii.crc32(raw)])
    add(b"</audio>")
    return parts


if __name__ == "__main__":
    for raw, events in fixture(13):
        print(raw.hex(), events)
