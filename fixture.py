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

    for start in (0, 3, 6):
        channels = list(range(start, start + 3))
        texts = {i: sample(i) for i in channels}
        for i in channels:
            add(line([i, "draft", texts[i] + "X"]))
        for i in reversed(channels):
            add(line([i, "rewind", 1]))
            add(line([i, "draft", "好"]))
        for i in [channels[1], channels[0], channels[2]]:
            add(line([i, "commit", len(texts[i])]), [i, texts[i]])
        for i in channels:
            add(line([i, "commit", 1]), [i, "好"])
            add(line([i, "close", 0]))
    return parts


if __name__ == "__main__":
    for raw, events in fixture(13):
        print(raw.hex(), events)
