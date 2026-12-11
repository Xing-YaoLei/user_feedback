#!/usr/bin/env python3
"""AI-20261211-P24 本地测试入口。

用法（题目指定的解释器）::

    /Users/.../runtime/bin/python -I run_tests.py [-v]

覆盖：
1. 公开样例：P24.py 生成器的默认样例(4 条记录, seed 17)必须与
   question.json 中样例字节数 178 / 事件数 32 / 事件预览一致。
2. 多组随机样例(不同 seed / 记录数)：任意合法切块下，事件序列与
   "按分隔符切词 + Decimal.as_tuple()" 的独立参考实现逐项相等。
3. 分块不变性：逐字节、随机块、整块、以及切在词项内部的块，
   事件序列与位置完全相同；每块的事件在该块返回时即可读。
4. 空闲不变性：feed(b"") 恒为空，且不改变位置与残词。
5. 边界语法：负零 / 末尾小数零 / 指数缺数字 / 孤立小数点 /
   指数正负号 / 大小写 E / 前导零 / 超长数字与指数等。
6. 资源：长流(10 万词项)下待完成缓冲不随流长增长，位置计数精确。
"""

from __future__ import annotations

import base64
import json
import os
import random
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import P24  # 随题样例生成器 / 基线
from solution import StreamDecoder, classify_token, decode_events

FAILURES: list[str] = []
CHECKS = 0


def check(cond: bool, label: str) -> bool:
    global CHECKS
    CHECKS += 1
    if not cond:
        FAILURES.append(label)
    return cond


def ref_classify(text: str) -> list:
    """独立参考分类(直接照 P24.py 的写法，不复用被测函数)。"""
    import decimal
    from decimal import Decimal
    try:
        d = Decimal(text).as_tuple()
    except decimal.InvalidOperation:
        return ["bad", text]
    return ["decimal", d.sign, "".join(map(str, d.digits)), d.exponent]


def reference_events(data: bytes) -> list:
    """独立参考：按分隔符切词，逐个用 Decimal(题目基线)分类。"""
    out = []
    buf = bytearray()
    for i, byte in enumerate(data):
        if byte in (0x20, 0x09, 0x0A):
            if buf:
                out.append([i + 1,
                            ref_classify(buf.decode("utf-8", "surrogateescape"))])
                buf.clear()
            if byte == 0x0A:
                out.append([i + 1, ["line"]])
        else:
            buf.append(byte)
    return out


def run_chunked(data: bytes, sizes) -> list:
    """按给定块大小序列喂入，收集事件；块大小循环使用。"""
    dec = StreamDecoder()
    out = []
    if not sizes:
        return dec.feed(data)
    i = 0
    k = 0
    while i < len(data):
        size = sizes[k % len(sizes)]
        k += 1
        chunk = data[i:i + size]
        i += len(chunk)
        out.extend(dec.feed(chunk))
    return out


def wire_from(records: int, seed: int) -> bytes:
    pack = P24.decimal_tokens(random.Random(seed), records)
    return bytes(pack.data)


# ---------------------------------------------------------------- 样例
def test_public_sample() -> None:
    qpath = os.path.join(HERE, "question.json")
    question = json.load(open(qpath, encoding="utf-8"))
    expected_bytes = question["随题样例"]["样例字节数"]
    expected_count = question["随题样例"]["事件数"]
    preview = question["随题样例"]["事件预览"]

    data = wire_from(4, 17)
    ref = reference_events(data)
    check(len(data) == expected_bytes,
          f"样例字节数 {len(data)} != {expected_bytes}")
    check(len(ref) == expected_count,
          f"参考事件数 {len(ref)} != {expected_count}")
    check(ref[: len(preview)] == preview, "参考实现与样例事件预览不一致")

    whole = StreamDecoder().feed(data)
    check(whole == ref, "整块喂入结果与参考不一致")
    check([p for p, _ in whole] == [p for p, _ in ref],
          "整块喂入位置与参考不一致")
    # 事件预览是完整 32 项事件的前缀
    preview_ok = len(preview) <= len(whole) and whole[: len(preview)] == preview
    check(preview_ok, "样例事件预览不一致")

    # 逐字节 + 随机块
    check(run_chunked(data, [1]) == ref, "逐字节喂入结果与参考不一致")
    rng = random.Random(20261211)
    for trial in range(20):
        sizes = [rng.randint(1, 7) for _ in range(rng.randint(1, 6))]
        got = run_chunked(data, sizes)
        check(got == ref, f"块 {sizes} 下结果与参考不一致")
    # 切词项内部的块：前缀逐字节切
    check(decode_events(data, chunk_size=1) == ref, "chunk_size=1 不一致")


# ------------------------------------------------------- 随机样例与切块
def test_random_samples() -> None:
    rng = random.Random(424242)
    for seed in range(1, 13):
        for records in (1, 2, 5):
            data = wire_from(records, seed)
            ref = reference_events(data)
            got = StreamDecoder().feed(data)
            check(got == ref, f"seed={seed} records={records} 整块不一致")
            for _ in range(4):
                sizes = [rng.randint(1, 13) for _ in range(rng.randint(1, 5))]
                check(run_chunked(data, sizes) == ref,
                      f"seed={seed} records={records} 块 {sizes} 不一致")


def test_chunk_readability() -> None:
    """同一块覆盖多个完成点时，事件必须在该块返回时全部按序可读。"""
    data = wire_from(3, 7)
    ref = reference_events(data)
    dec = StreamDecoder()
    got = []
    i = 0
    sizes = [5, 1, 17, 3, 40]
    k = 0
    while i < len(data):
        size = sizes[k % len(sizes)]
        k += 1
        chunk = data[i:i + size]
        start_pos = i
        i += len(chunk)
        batch = dec.feed(chunk)
        # 本次返回的事件位置必须落在 (start_pos, i] 内且严格递增
        last = start_pos
        for pos, _payload in batch:
            check(start_pos < pos <= i, f"块内位置 {pos} 越界 ({start_pos},{i}]")
            check(pos > last, f"块内位置未严格递增: {pos} <= {last}")
            last = pos
        got.extend(batch)
    check(got == ref, "多完成点块的事件序列与参考不一致")
    # 至少一个块确实覆盖了多个完成点
    sizes = [9]
    multi = 0
    dec = StreamDecoder()
    for i in range(0, len(data), 9):
        n = len(dec.feed(data[i:i + 9]))
        multi += n > 1
    check(multi > 0, "测试本身未覆盖多完成点块，用例有效性不足")


def test_idle() -> None:
    data = wire_from(2, 5)
    ref = reference_events(data)
    dec = StreamDecoder()
    out = []
    out.extend(dec.feed(data[:7]))
    pos_before, pend_before = dec.position, dec.pending_bytes
    for _ in range(5):
        check(dec.feed(b"") == [], "空闲块产生了事件")
        check(dec.position == pos_before, "空闲块改变了位置")
        check(dec.pending_bytes == pend_before, "空闲块改变了残词")
    out.extend(dec.feed(data[7:]))
    check(out == ref, "含空闲块的结果与参考不一致")
    # 全新解码器上的空闲调用
    fresh = StreamDecoder()
    check(fresh.feed(b"") == [] and fresh.position == 0, "初始空闲调用不干净")


# ------------------------------------------------------------ 语法边界
EDGE_CASES = {
    # 合法：与 Decimal.as_tuple() 一致
    "0": ["decimal", 0, "0", 0],
    "-0": ["decimal", 1, "0", 0],
    "+0.0": ["decimal", 0, "0", -1],
    "000.000": ["decimal", 0, "0", -3],
    "9.00": ["decimal", 0, "900", -2],
    "-53.000e-7": ["decimal", 1, "53000", -10],
    "-0.000e7": ["decimal", 1, "0", 4],
    "1.10e-100": ["decimal", 0, "110", -102],
    "4e+209": ["decimal", 0, "4", 209],
    "6.25E-9": ["decimal", 0, "625", -11],
    "1.": ["decimal", 0, "1", 0],
    ".5": ["decimal", 0, "5", -1],
    "01": ["decimal", 0, "1", 0],
    "1e+5": ["decimal", 0, "1", 5],
    "1e05": ["decimal", 0, "1", 5],
    "1e-05": ["decimal", 0, "1", -5],
    # 非法：缺指数数字 / 孤立点 / 空 / 多符号 / 重复点
    "1e+": ["bad", "1e+"],
    "1e-": ["bad", "1e-"],
    "1e": ["bad", "1e"],
    ".": ["bad", "."],
    "1.2.3": ["bad", "1.2.3"],
    "--1": ["bad", "--1"],
    "+": ["bad", "+"],
    "-": ["bad", "-"],
}


def test_edge_cases() -> None:
    for text, expected in EDGE_CASES.items():
        check(classify_token(text) == expected,
              f"classify({text!r})={classify_token(text)!r} != {expected!r}")
    # 组成一条流：交替合法/非法，验证"非法项之后继续"
    tokens = list(EDGE_CASES)
    wire = b"".join(t.encode() + (b" " if i % 2 else b"\t")
                    for i, t in enumerate(tokens))
    wire += b"\n"
    ref = reference_events(wire)
    check(StreamDecoder().feed(wire) == ref, "边界词项流与参考不一致")
    check(len(ref) == len(tokens) + 1, "边界词项流事件数不符")
    # 超长数字串与极端指数
    long_digits = "9" * 5000
    check(classify_token(long_digits) == ["decimal", 0, long_digits, 0],
          "5000 位数字被截断或改写")
    check(classify_token("1e999999999999999999") ==
          ["decimal", 0, "1", 999999999999999999], "最大指数处理错误")
    check(classify_token("1e9999999999999999999") ==
          ["bad", "1e9999999999999999999"], "超界指数未报 bad")
    # 词项被分块切开(含多字节 UTF-8 边界与非法字节)
    for raw in (b"-0.000e7 ", b"1e+ ", b". ", "١٢٣ ".encode(), b"\xff\xfe "):
        for cut in range(1, len(raw)):
            dec = StreamDecoder()
            got = dec.feed(raw[:cut]) + dec.feed(raw[cut:])
            exp = reference_events(raw)
            if raw[:1] == b"\xff":
                # 非法 UTF-8 字节：只验证不抛异常且位置正确
                check(len(got) == 1 and got[0][0] == len(raw),
                      f"非法字节 {raw!r} 分块 cut={cut} 处理异常")
                continue
            check(got == exp, f"{raw!r} 在 cut={cut} 处分开结果不一致")
    # 换行紧跟词项(无空格)
    check(StreamDecoder().feed(b"1.5\n") ==
          [[4, ["decimal", 0, "15", -1]], [4, ["line"]]],
          "换行结束残词的事件顺序错误")
    # 连续分隔符不产生空词项事件
    check(StreamDecoder().feed(b" \t\n") == [[3, ["line"]]],
          "连续分隔符产生了空词项事件")


def test_cli_matches_api() -> None:
    """CLI 输出(逐行 JSON)必须与 API 事件完全一致，含分块与纯负载模式。"""
    import subprocess
    data = wire_from(3, 11)
    ref = reference_events(data)
    py = sys.executable
    for extra, strip in (([], False), (["--chunk-size", "5"], False),
                         (["--chunk-size", "1", "--payload-only"], True)):
        proc = subprocess.run([py, "-I", os.path.join(HERE, "solution.py"), *extra],
                              input=data, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE)
        check(proc.returncode == 0, f"CLI 退出码 {proc.returncode}: "
                                    f"{proc.stderr.decode(errors='replace')}")
        rows = [json.loads(line) for line in proc.stdout.decode().splitlines()]
        expected = [e for _p, e in ref] if strip else ref
        check(rows == expected, f"CLI 参数 {extra} 输出与 API 不一致")


# ------------------------------------------------------------ 资源读数
def test_resources() -> None:
    dec = StreamDecoder()
    token = b"-53.000e-7\t"
    peak_pending = 0
    produced = 0
    t0 = time.perf_counter()
    chunk = token * 512
    for _ in range(196):  # 约 10 万词项
        for _pos, _payload in dec.feed(chunk):
            produced += 1
        peak_pending = max(peak_pending, len(dec.pending_bytes))
    dt = time.perf_counter() - t0
    nbytes = len(chunk) * 196
    check(produced == 512 * 196, f"长流事件数 {produced} != {512 * 196}")
    check(dec.position == nbytes, f"长流位置 {dec.position} != {nbytes}")
    check(peak_pending <= len(token) - 1,
          f"残词缓冲增长到 {peak_pending} 字节，未随流长度保持有界")
    print(f"    [资源] {nbytes} 字节 / {produced} 事件，"
          f"峰值残词 {peak_pending} 字节，单线程耗时 {dt * 1000:.1f} ms")


# ---------------------------------------------------------------- 入口
def main(argv=None) -> int:
    verbose = "-v" in (argv or sys.argv[1:])
    tests = [
        ("公开样例", test_public_sample),
        ("随机样例", test_random_samples),
        ("块内可读性", test_chunk_readability),
        ("空闲不变性", test_idle),
        ("语法边界", test_edge_cases),
        ("CLI 一致性", test_cli_matches_api),
        ("资源读数", test_resources),
    ]
    print(f"Python {sys.version.split()[0]}  {os.path.basename(sys.executable)}")
    for name, fn in tests:
        before = len(FAILURES)
        t0 = time.perf_counter()
        fn()
        dt = (time.perf_counter() - t0) * 1000
        status = "PASS" if len(FAILURES) == before else "FAIL"
        print(f"[{status}] {name}  ({dt:.1f} ms)")
        if verbose and len(FAILURES) > before:
            for msg in FAILURES[before:]:
                print(f"       - {msg}")
    print(f"共 {CHECKS} 项检查，失败 {len(FAILURES)} 项")
    if FAILURES:
        for msg in FAILURES[:20]:
            print(f"  FAIL: {msg}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
