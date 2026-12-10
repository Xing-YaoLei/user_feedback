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

    for i in range(7):
        texts = [
            json.dumps({"word": sample(i + k), "round": i}, ensure_ascii=False)
            for k in (0, 1)
        ]
        for ix in (0, 1):
            add(line([ix, "open", texts[ix][:5]]))
        for ix in (1, 0):
            add(line([ix, "more", texts[ix][5:]]))
        for ix in (i % 2, 1 - i % 2):
            add(line([ix, "seal", ""]), [ix, json.loads(texts[ix])])
    return parts


if __name__ == "__main__":
    for raw, events in fixture(13):
        print(raw.hex(), events)
