"""AI-20261211-P24 流式十进制词项解码器。

题面语义
--------
* 输入是任意切块的字节流；词项之间用空格(0x20)或制表(0x09)分隔，
  换行(0x0A)另发一个结束事件。
* 合法词项按 ``Decimal(text).as_tuple()`` 的形状输出::

      ["decimal", sign, digits, exponent]

  即保留符号(0 正 / 1 负，负零因此可与零区分)、有效数字串
  (词项末尾的小数零保留，如 ``"9.00" -> ("900", -2)``)与十进制指数。
* 无法解析的词项原样报告 ``["bad", 原文]``，后续合法词项继续输出。
* 词项在第一个分隔符到达时才产生事件；事件位置是"一基已收字节数"，
  即处理完该分隔符后累计读入的字节总数。同一块里若有多个完成点，
  它们按顺序全部出现在该次 ``feed`` 的返回值里。
* 没有分隔符的残词在流结束时也不会被发出(题面只规定分隔符触发)；
  空块(空闲)不改变任何状态，也不产生事件。

实现只保留"当前未完成词项"的字节，因此内存占用与词项长度相关，
与流总长度无关。
"""

from __future__ import annotations

import re
from decimal import Decimal, DecimalException

__all__ = [
    "StreamDecoder",
    "Decoder",
    "DecimalStreamDecoder",
    "classify_token",
    "decode_events",
    "decode_payloads",
    "iter_events",
    "process",
]

#: 词项分隔符：空格与制表。
_SEPARATORS = (0x20, 0x09)
#: 换行单独产生 line 事件，同时也会结束一个尚未完成的词项。
_NEWLINE = 0x0A
_DELIM_RE = re.compile(rb"[ \t\n]")


def classify_token(text: str) -> list:
    """把一个词项的文本分类为事件负载。

    合法十进制(与随题基线一致，直接采用 ``decimal.Decimal`` 的语法与
    ``as_tuple()`` 结果)返回 ``["decimal", sign, digits, exponent]``；
    其余(缺少指数数字、孤立小数点、空串等)返回 ``["bad", text]``。
    """
    try:
        tup = Decimal(text).as_tuple()
    except (DecimalException, ValueError):
        return ["bad", text]
    return ["decimal", tup.sign, "".join(map(str, tup.digits)), tup.exponent]


class StreamDecoder:
    """增量式字节流解码器。

    ``feed(data)`` 返回本次调用中变得可读的事件列表，每项形如
    ``[pos, payload]``，``pos`` 是事件完成时累计读入的字节数(一基)。
    ``feed(b"")`` 是空闲调用，恒返回空列表且不改变状态。
    """

    __slots__ = ("_buf", "_pos")

    def __init__(self) -> None:
        self._buf = bytearray()  # 尚未遇到分隔符的词项字节
        self._pos = 0           # 已读入的字节总数

    # ---- 只读状态 -------------------------------------------------
    @property
    def position(self) -> int:
        """目前已读入的字节总数(事件位置即基于该计数)。"""
        return self._pos

    @property
    def pending_bytes(self) -> bytes:
        """当前尚未完成的词项字节(流结束时不会自动发出)。"""
        return bytes(self._buf)

    # ---- 增量输入 -------------------------------------------------
    def feed(self, data) -> list:
        """喂入一块字节，返回其中(按完成顺序)可读的事件。"""
        if isinstance(data, str):
            # 便捷支持：按 UTF-8 编码，位置仍是字节计数。
            data = data.encode("utf-8")
        elif isinstance(data, (bytearray, memoryview)):
            data = bytes(data)
        if not data:
            return []

        base = self._pos
        n = len(data)
        start = 0
        buf = self._buf  # 直接复用内部 bytearray
        out = []

        for match in _DELIM_RE.finditer(data):
            j = match.start()
            if j > start or buf:
                buf += data[start:j]
                out.append([base + j + 1,
                            classify_token(buf.decode("utf-8", "surrogateescape"))])
                buf.clear()
            if match.group() == b"\n":
                out.append([base + j + 1, ["line"]])
            start = j + 1

        if start < n:  # 尾部残词留到下一次
            buf += data[start:]

        self._pos = base + n
        return out

    def finish(self) -> list:
        """标记流结束；题面语义下残词不产生事件，恒返回空列表。"""
        return []

    # 语义化别名
    def feed_events(self, data) -> list:
        """同 ``feed``，但只返回事件负载(不含位置)。"""
        return [payload for _pos, payload in self.feed(data)]

    def __call__(self, data) -> list:
        return self.feed(data)


# 常见命名兼容
Decoder = StreamDecoder
DecimalStreamDecoder = StreamDecoder


# ---- 便利函数 ------------------------------------------------------
def decode_events(data, chunk_size: int | None = None) -> list:
    """一次性解码整段输入，返回 ``[[pos, payload], ...]``。

    ``chunk_size`` 指定模拟的分块大小(用于验证分块无关性)，缺省整块喂入。
    """
    dec = StreamDecoder()
    if not chunk_size or chunk_size <= 0:
        return dec.feed(data)
    if isinstance(data, str):
        data = data.encode("utf-8")
    out = []
    for i in range(0, len(data), chunk_size):
        out.extend(dec.feed(data[i:i + chunk_size]))
    return out


def decode_payloads(data, chunk_size: int | None = None) -> list:
    """同 :func:`decode_events`，但只返回事件负载。"""
    return [payload for _pos, payload in decode_events(data, chunk_size)]


def iter_events(chunks):
    """按块迭代输入，逐块产出 ``[pos, payload]`` 事件。"""
    dec = StreamDecoder()
    for chunk in chunks:
        yield from dec.feed(chunk)


def process(data, chunk_size: int | None = None) -> list:
    """``decode_payloads`` 的简短别名。"""
    return decode_payloads(data, chunk_size)


# ---- 命令行入口 ----------------------------------------------------
def _main(argv=None) -> int:
    import argparse
    import json
    import sys

    parser = argparse.ArgumentParser(
        description="流式解码十进制词项流；stdin 为原始字节，"
                    "stdout 每行一个 [位置, 事件] JSON 数组。")
    parser.add_argument("--chunk-size", type=int, default=0,
                        help="读入块大小(字节)，0 表示按默认的流式块读取")
    parser.add_argument("--payload-only", action="store_true",
                        help="只输出事件负载，不输出一基字节位置")
    args = parser.parse_args(argv)

    dec = StreamDecoder()
    stream_in = sys.stdin.buffer
    stream_out = sys.stdout.buffer
    read_size = args.chunk_size if args.chunk_size > 0 else 65536

    def emit(events) -> None:
        for pos, payload in events:
            row = payload if args.payload_only else [pos, payload]
            line = json.dumps(row, ensure_ascii=True,
                              separators=(",", ":")).encode("ascii")
            stream_out.write(line + b"\n")

    while True:
        chunk = stream_in.read(read_size)
        if not chunk:
            break
        emit(dec.feed(chunk))
    stream_out.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
