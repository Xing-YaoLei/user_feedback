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

    add(b"--MIX\r\n")
    for i in range(9):
        body = rng.randbytes(13) + b"\r\n--MIXx" + sample(i).encode()
        add(("ID: " + str(i) + "\r\n\r\n").encode())
        add(body)
        add(
            b"\r\n--MIX" + (b"--\r\n" if i == 8 else b"\r\n"),
            [i, len(body), zlib.crc32(body)],
        )
    return parts


if __name__ == "__main__":
    for raw, events in fixture(13):
        print(raw.hex(), events)
