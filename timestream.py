"""AI-024 -- 时标流增量解码器
================================

线上格式（与随题 ``fixture.py`` 完全一致）
------------------------------------------
::

    container := channel:u8 | anchor:i32-le | payload_len:uvarint | payload
    payload   := delta:zigzag-uvarint  *  恰好占满 payload_len 个字节

* ``channel``：通道号（u8）；
* ``anchor``：该容器的起始绝对时刻，有符号 32 位小端；
* ``payload_len``：无符号 LEB128，只表示负载的**字节数**（不是差值个数）；
* ``payload``：一串可正可负的变长时间差，每个差值用 zigzag 编成的
  无符号 LEB128 表示。

解析语义
--------
* 每个差值（varint）的**末字节**一到，立刻产出 ``[channel, anchor]``，
  其中 ``anchor`` 已按该差值推进；不必等负载结束，更不必等下一个容器。
* 容器切换（通道切换）后，从新容器的 ``anchor`` 重新计数。
* 事件在差值闭合的字节处即时成熟：输入仍开放、上游停顿时，截至已到达
  字节的全部成熟事件都已经可以读到，不欠发、不多发。

交付通道只有一个
----------------
:meth:`TimestampDecoder.feed` 的返回值是“本次调用新成熟的事件”，也是唯一
的交付通道；解码器**不另设事件缓冲区**，同一事件只会交付一次。流内事件
本来就与字节一一对应，缓冲区既无必要，又容易造成重复计入。

恢复
----
:meth:`TimestampDecoder.snapshot` 在**任意字节位置**可用，返回 ≤256 字节的
可序列化状态（阶段、通道、当前锚点、负载剩余字节数、当前未闭合 varint 的
已到字节）。:meth:`TimestampDecoder.restore` 只凭该资料 + 余下输入重建，
**不重发已经发布的事件**：已闭合的差值在资料里只剩“当前锚点”这一个基准，
不会再被解码一次。

API
---
::

    dec = TimestampDecoder()
    events = dec.feed(chunk)          # 本次新成熟的 [channel, time]，同一事件只交付一次

    blob = dec.snapshot()             # <= 256 字节，任意字节边界可用
    text = dec.snapshot_hex()         # 同一份资料的十六进制（便于放进 JSON）
    dec2 = TimestampDecoder.restore(blob)
    dec3 = TimestampDecoder.restore_hex(text)

    dec.state                         # 只读状态视图，便于断言/日志
"""

from __future__ import annotations

import struct
import sys
import zlib
from typing import Iterator, List, Sequence

# 事件是 [通道号, 绝对时刻]，与随题 fixture / 样例的 JSON 形状一致。
Event = List[int]

# 解析阶段
CHANNEL = 0       # 等待通道号
ANCHOR = 1        # 收集 4 字节起始时刻
PAYLOAD_LEN = 2   # 收集负载长度 varint
PAYLOAD = 3       # 收集差值 varint

_PHASE_NAMES = {
    CHANNEL: "channel",
    ANCHOR: "anchor",
    PAYLOAD_LEN: "payload-length",
    PAYLOAD: "delta",
}

# 64 位以内的 varint 最多 10 字节；限制它同时给出快照长度的上界。
MAX_VARINT_BYTES = 10
MAX_SNAPSHOT_BYTES = 256

_SNAP_MAGIC = 0x54   # 'T'
_SNAP_VERSION = 1
_SNAP_OVERHEAD = 4   # magic + version + phase + channel
_SNAP_CRC = 4


class DecodeError(ValueError):
    """输入字节流或恢复资料不合法。"""


# ---------------------------------------------------------------------------
# varint / zigzag 基础操作
# ---------------------------------------------------------------------------

def zigzag_decode(n: int) -> int:
    """无符号 LEB128 值 -> 有符号差值。"""
    return (n >> 1) ^ -(n & 1)


def zigzag_encode(v: int) -> int:
    """有符号差值 -> 无符号 LEB128 值。"""
    return 2 * v if v >= 0 else -2 * v - 1


def _put_uvarint(out: bytearray, n: int) -> None:
    if n < 0:
        raise DecodeError("unsigned varint cannot be negative")
    while n >= 0x80:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    out.append(n)


def _put_svarint(out: bytearray, v: int) -> None:
    _put_uvarint(out, zigzag_encode(v))


def _get_uvarint(buf: bytes, pos: int) -> "tuple[int, int]":
    value = 0
    shift = 0
    used = 0
    while True:
        if pos >= len(buf):
            raise DecodeError("truncated varint in snapshot")
        b = buf[pos]
        pos += 1
        used += 1
        value |= (b & 0x7F) << shift
        if not b & 0x80:
            return value, pos
        shift += 7
        if used >= MAX_VARINT_BYTES:
            raise DecodeError("varint too long in snapshot")


def _get_svarint(buf: bytes, pos: int) -> "tuple[int, int]":
    raw, pos = _get_uvarint(buf, pos)
    return zigzag_decode(raw), pos


def _decode_uvarint_bytes(buf: bytes) -> int:
    value = 0
    shift = 0
    for b in buf:
        value |= (b & 0x7F) << shift
        shift += 7
    return value


# ---------------------------------------------------------------------------
# 增量解码器
# ---------------------------------------------------------------------------

class TimestampDecoder:
    """逐块喂入字节，在差值末字节处即时产出 ``[channel, absolute_time]``。"""

    __slots__ = ("_phase", "_chan", "_anchor", "_remaining", "_partial")

    def __init__(self) -> None:
        self._phase = CHANNEL
        self._chan = 0
        self._anchor = 0
        self._remaining = 0
        self._partial = bytearray()   # 当前字段已到的字节（anchor / plen / delta）

    # -- 输入 -----------------------------------------------------------
    def feed(self, data) -> List[Event]:
        """喂入任意分块的 bytes，返回本次新成熟的事件（唯一交付通道）。"""
        if isinstance(data, str):
            raise TypeError("feed() expects a bytes-like object, not str")
        mv = memoryview(data)
        if mv.ndim != 1 or mv.itemsize != 1:
            mv = mv.cast("B")
        out: List[Event] = []
        consume = self._consume
        for byte in mv:
            consume(byte, out)
        return out

    # ``push`` 是 ``feed`` 的同义写法，方便按推流习惯调用。
    push = feed

    # -- 字节状态机 -------------------------------------------------------
    def _consume(self, b: int, out: List[Event]) -> None:
        phase = self._phase

        if phase == CHANNEL:
            self._chan = b
            self._anchor = 0          # 新容器尚未给出锚点，不保留上一容器的值
            self._remaining = 0
            self._partial.clear()
            self._phase = ANCHOR
            return

        if phase == ANCHOR:
            partial = self._partial
            partial.append(b)
            if len(partial) == 4:
                self._anchor = int.from_bytes(partial, "little", signed=True)
                partial.clear()
                self._phase = PAYLOAD_LEN
            return

        if phase == PAYLOAD_LEN:
            partial = self._partial
            partial.append(b)
            if b & 0x80:
                if len(partial) >= MAX_VARINT_BYTES:
                    raise DecodeError("payload length varint too long")
                return
            length = _decode_uvarint_bytes(partial)
            partial.clear()
            self._remaining = length
            self._phase = PAYLOAD if length else CHANNEL
            return

        # PAYLOAD：差值逐字节累积，末字节一到立即发布绝对时刻。
        partial = self._partial
        partial.append(b)
        self._remaining -= 1
        if not b & 0x80:
            self._anchor += zigzag_decode(_decode_uvarint_bytes(partial))
            partial.clear()
            out.append([self._chan, self._anchor])
        elif len(partial) >= MAX_VARINT_BYTES:
            raise DecodeError("delta varint too long")

        if self._remaining == 0:
            if partial:
                # 负载字节数用尽时差值仍未闭合：流不合法，绝不凭空发布。
                raise DecodeError("container payload ends inside a delta")
            self._phase = CHANNEL

    # -- 恢复资料 ---------------------------------------------------------
    def snapshot(self) -> bytes:
        """返回 ≤256 字节的恢复资料；任意字节边界均可调用。"""
        body = bytearray((_SNAP_MAGIC, _SNAP_VERSION, self._phase, self._chan & 0xFF))
        _put_svarint(body, self._anchor)
        # remaining 只在 PAYLOAD 阶段有意义；其余阶段写 0，让资料规范唯一。
        _put_uvarint(body, self._remaining if self._phase == PAYLOAD else 0)
        partial = self._partial
        if len(partial) > MAX_VARINT_BYTES:
            raise DecodeError("internal error: partial buffer too long")
        body.append(len(partial))
        body.extend(partial)
        body.extend(struct.pack("<I", zlib.crc32(body) & 0xFFFFFFFF))
        blob = bytes(body)
        if len(blob) > MAX_SNAPSHOT_BYTES:
            raise DecodeError(
                "snapshot is %d bytes, over the %d-byte budget"
                % (len(blob), MAX_SNAPSHOT_BYTES)
            )
        return blob

    def snapshot_hex(self) -> str:
        """恢复资料的十六进制形式（便于放进 JSON / 文本通道）。"""
        text = self.snapshot().hex()
        if len(text) / 2 > MAX_SNAPSHOT_BYTES:
            raise DecodeError("hex snapshot over the byte budget")
        return text

    @classmethod
    def restore(cls, blob) -> "TimestampDecoder":
        """从恢复资料重建解码器；已发布事件不在资料里，因此不会重发。"""
        data = bytes(blob)
        if len(data) < _SNAP_OVERHEAD + 2 + 1 + _SNAP_CRC:
            raise DecodeError("snapshot too short")
        if len(data) > MAX_SNAPSHOT_BYTES:
            raise DecodeError("snapshot too long")
        body = data[:-_SNAP_CRC]
        (crc,) = struct.unpack("<I", data[-_SNAP_CRC:])
        if zlib.crc32(body) & 0xFFFFFFFF != crc:
            raise DecodeError("snapshot checksum mismatch")
        if body[0] != _SNAP_MAGIC:
            raise DecodeError("bad snapshot magic")
        if body[1] != _SNAP_VERSION:
            raise DecodeError("unsupported snapshot version")

        phase = body[2]
        if phase > PAYLOAD:
            raise DecodeError("bad snapshot phase")
        chan = body[3]

        pos = _SNAP_OVERHEAD
        anchor, pos = _get_svarint(body, pos)
        remaining, pos = _get_uvarint(body, pos)
        if pos >= len(body):
            raise DecodeError("truncated partial length")
        plen = body[pos]
        pos += 1
        if plen > MAX_VARINT_BYTES or pos + plen != len(body):
            raise DecodeError("bad partial buffer in snapshot")
        partial = bytes(body[pos:])

        if phase == CHANNEL and plen:
            raise DecodeError("stray partial bytes in channel phase")
        if phase == ANCHOR and plen >= 4:
            raise DecodeError("anchor partial buffer too long")
        if phase == PAYLOAD_LEN and remaining:
            raise DecodeError("payload-length phase with remaining bytes")
        if phase in (PAYLOAD_LEN, PAYLOAD) and plen and not partial[-1] & 0x80:
            raise DecodeError("partial varint already terminated")
        if phase == PAYLOAD and remaining < 1:
            raise DecodeError("payload phase without remaining bytes")

        obj = cls()
        obj._phase = phase
        obj._chan = chan
        obj._anchor = anchor
        obj._remaining = remaining
        obj._partial = bytearray(partial)
        return obj

    @classmethod
    def restore_hex(cls, text) -> "TimestampDecoder":
        """从十六进制形式恢复。"""
        if isinstance(text, bytes):
            text = text.decode("ascii")
        return cls.restore(bytes.fromhex(text.strip()))

    # -- 诊断 -------------------------------------------------------------
    @property
    def state(self) -> dict:
        """便于打印/断言的只读状态视图。"""
        return {
            "phase": _PHASE_NAMES[self._phase],
            "channel": self._chan,
            "anchor": self._anchor,
            "remaining": self._remaining if self._phase == PAYLOAD else 0,
            "partial": bytes(self._partial).hex(),
            "partial_bytes": len(self._partial),
        }

    def __repr__(self) -> str:
        return (
            "<TimestampDecoder phase=%s chan=%d anchor=%d remaining=%d partial=%d>"
            % (
                _PHASE_NAMES[self._phase],
                self._chan,
                self._anchor,
                self._remaining,
                len(self._partial),
            )
        )


# 别名，便于按 Decoder 名字导入。
Decoder = TimestampDecoder


# ---------------------------------------------------------------------------
# 便捷函数
# ---------------------------------------------------------------------------

def decode(data) -> List[Event]:
    """一次性解码完整字节流。"""
    return TimestampDecoder().feed(data)


def iter_events(chunks: Sequence) -> Iterator[Event]:
    """按块迭代解码，边读边产出事件。"""
    dec = TimestampDecoder()
    for chunk in chunks:
        yield from dec.feed(chunk)


def main(argv) -> int:
    """读 stdin（二进制；``-x`` 时把 stdin 当十六进制文本），逐行打印事件 JSON。"""
    import json

    raw = sys.stdin.buffer.read()
    if "-x" in argv:
        raw = bytes.fromhex(raw.decode("ascii").replace("\n", "").replace(" ", ""))
    for event in TimestampDecoder().feed(raw):
        sys.stdout.write(json.dumps(event, separators=(",", ":")) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
