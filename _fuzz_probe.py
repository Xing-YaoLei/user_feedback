#!/usr/bin/env python3
"""Throwaway differential fuzz for pro258 (not part of the delivered entry)."""
import os, random, sys, zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mimeboundary import (  # noqa: E402
    MimeBoundaryParser, iter_events,
    BOUNDARY_ORDINARY as ORD, BOUNDARY_CLOSING as CLOSE, PREAMBLE_LINE as PRE,
)

NEAR = [
    b"\r\n--MIXx", b"\r\n--MIXZ", b"\r\n--MIX-", b"\r\n--MIX--x",
    b"\r\n--MIX\rX", b"\r\n--MIX\n", b"\r\n--MIX ", b"\r\n--MIX\x00",
    b"\r\n--MIXx\xe8\x93\x9d\n\xe5\x85\x89", b"--MIXx", b"\r\n--MI",
    b"\r\n--MIX", b"\r\n--MIX\r", b"\r\n--MIX--",
]


def ref_parse(s):
    assert s.startswith(PRE)
    pos = len(PRE)
    out = []
    while True:
        he = s.index(b"\r\n\r\n", pos)
        hid = int(s[pos:he].split(b"ID:")[1].strip())
        bs = he + 4
        cands = []
        for p, d in ((s.find(ORD, bs), ORD), (s.find(CLOSE, bs), CLOSE)):
            if p >= 0:
                cands.append((p, d))
        st, d = min(cands, key=lambda x: x[0])
        body = s[bs:st]
        out.append([hid, len(body), zlib.crc32(body) & 0xFFFFFFFF])
        if d is CLOSE:
            return out
        pos = st + len(d)


def chunks(s, rng, choices):
    out, pos = [], 0
    while pos < len(s):
        n = rng.choice(choices)
        out.append(s[pos:pos + n])
        pos += n
    return out


def main():
    rng = random.Random(987654321)
    streams = cuts = migrations = maxblob = injected = 0
    for trial in range(400):
        k = rng.randrange(1, 7)
        ids = [rng.randrange(0, 1000) for _ in range(k)]
        parts = []
        for i in range(k):
            body = b""
            for _attempt in range(50):
                buf = bytearray(rng.randbytes(rng.randrange(0, 260)))
                for _ in range(rng.randrange(0, 5)):
                    tok = rng.choice(NEAR)
                    injected += 1
                    at = rng.randrange(0, len(buf) + 1)
                    buf[at:at] = tok
                body = bytes(buf)
                if ORD not in body and CLOSE not in body:
                    break
            else:
                raise RuntimeError("generator could not build clean body")
            parts.append((ids[i], body))
        s = PRE + b"".join(
            b"ID: %d\r\n\r\n" % i + b + (CLOSE if idx == k - 1 else ORD)
            for idx, (i, b) in enumerate(parts)
        )
        want = ref_parse(s)
        # 注：生成器注入的前缀 token 可能在拼接处与真正分隔符凑出一条完整
        # 合法边界——按线格式这本来就该被当作边界；因此 fuzz 的预言机是独立
        # 参考解析器 ref_parse，而不是构造时的 parts 记账。fixture 级别的
        # 精确记账由 run_tests.py 另行逐事件断言。
        streams += 1

        p = MimeBoundaryParser()
        got = []
        mode = trial % 4
        if mode == 0:
            got = p.feed(s)
        elif mode == 1:
            for b in s:
                got += p.feed(bytes([b]))
        elif mode == 2:
            for c in chunks(s, rng, [1, 2, 3, 7, 13, 64]):
                got += p.feed(c)
        else:
            got = list(iter_events(chunks(s, rng, [1, 5, 33, 1000])))
        if got != want:
            print("MISMATCH trial", trial, "mode", mode, "len", len(s))
            print(" stream hex head:", s[:120].hex())
            print(" got :", got)
            print(" want:", want)
            return 1

        cut_iter = range(len(s) + 1) if len(s) < 700 else (rng.randrange(len(s) + 1) for _ in range(40))
        for cut in cut_iter:
            cuts += 1
            a = MimeBoundaryParser()
            pub = a.feed(s[:cut])
            blob = a.snapshot()
            maxblob = max(maxblob, len(blob))
            assert len(blob) <= 512
            b = MimeBoundaryParser.restore(blob)
            more = []
            for c in chunks(s[cut:], rng, [1, 1, 2, 4, 9, 50]):
                more += b.feed(c)
            assert pub + more == want, (trial, cut)
            assert more == want[len(pub):], (trial, cut)
            migrations += 1
    print(f"FUZZ OK streams={streams} tokens={injected} cuts={cuts} migrations={migrations} max_blob={maxblob}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
