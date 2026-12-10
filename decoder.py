"""AI-022 —— 前缀给长、CRC32 收尾的样本帧流式解码器。

线格式（逐帧连续排布，帧与帧之间没有分隔符）::

    varint(body_len) | body(body_len 字节) | crc32_le(body)（4 字节小端）

* varint 是 LEB128 无符号整数，最低 7 位在前；每帧正文长度为 0 也合法。
* 序号（sequence number）按 **帧** 计数：每消费一个完整帧就占用一个序号，
  校验失败的帧照样占用自己的序号，因此紧随其后的好帧序号是 ``i + 1``。
* 完整坏帧只发布一条 ``["bad_crc", seq]``，完整好帧发布 ``["ok", seq, sample]``，
  ``sample == json.loads(body)["s"]``。
* 事件在帧的最后一个字节（CRC 尾的第 4 个字节）到达时立即成熟 —— 既不提前
  （不会只看正文就下结论），也不等下一帧的第一个字节。
* :meth:`FrameDecoder.snapshot` 给出自包含的恢复资料：下一个待发序号 + 尚未
  消费的半帧字节。资料大小只与"未完成的帧"有关（本流所有帧 ≤ 153 字节），
  远小于 512 字节上限，可在任意字节处迁移；已发布事件的字节在快照前就已被
  丢弃，新实例不会重发。

资料大小：本流的帧都 ≤ 151 字节（seed 0..500 扫过的最长正文 147 字节），
最坏资料 157 字节。解码器不靠"碰巧够小"来满足 512 —— :meth:`feed` 在需要
保留半帧时检查该半帧能否装进 :data:`STATE_LIMIT`，装不下就抛
:class:`ProtocolError`，于是"可迁移"永远是硬保证；整帧一次性到齐时则不需要
保留任何状态，不受此限。

错误约定：长度前缀本身无法确定帧边界（varint 超过 5 字节，或正文长度超过
``max_body``）属于协议错误，抛 :class:`ProtocolError`，此后该解码器实例进入
错误态，不再接受输入 —— 因为此时"帧边界"已无从谈起，继续解析只会产出幻影事件。
"""

from __future__ import annotations

import json
import struct
import zlib

__all__ = [
    "FrameDecoder",
    "ProtocolError",
    "STATE_LIMIT",
    "MAX_BODY",
    "MAX_PREFIX_BYTES",
    "state_size_for",
    "decode_all",
]

#: 单份恢复资料的上限（题目公开约定）。
STATE_LIMIT = 512
#: 恢复资料格式版本。
STATE_VERSION = 1
#: 帧正文长度上限，防止被畸形前缀牵着无限缓冲。
MAX_BODY = 16 * 1024 * 1024
#: 长度前缀最多字节数（32 位够用；多于此视为帧边界不可确定）。
MAX_PREFIX_BYTES = 5
#: CRC32 尾部长度。
_CRC_TAIL = 4


class ProtocolError(ValueError):
    """线格式本身不成立（帧边界无法确定，或半帧无法在 512 字节内恢复）。"""


def _varint_len(n: int) -> int:
    """``n`` 的 LEB128 编码字节数（与 :func:`_encode_varint` 一致）。"""
    k = 1
    while n >= 0x80:
        n >>= 7
        k += 1
    return k


def state_size_for(ordinal: int, need: "int | None", buffered: int) -> int:
    """预估 :meth:`FrameDecoder.snapshot` 会产出多少字节。"""
    size = 1 + _varint_len(ordinal) + 1 + _varint_len(buffered) + buffered
    if need is not None:
        size += _varint_len(need)
    return size


def _encode_varint(n: int) -> bytes:
    """LEB128 无符号编码（低位组在前）。"""
    if n < 0:
        raise ValueError("varint 不能为负")
    out = bytearray()
    while n >= 0x80:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    out.append(n)
    return bytes(out)


def _decode_varint(buf: bytes, i: int, end: int, what: str) -> "tuple[int, int]":
    """从 ``buf[i:end]`` 读一个 varint，返回 ``(值, 新下标)``。"""
    val = 0
    shift = 0
    while True:
        if i >= end:
            raise ValueError(f"{what}被截断")
        b = buf[i]
        i += 1
        val |= (b & 0x7F) << shift
        if b < 0x80:
            return val, i
        shift += 7
        if shift >= 7 * MAX_PREFIX_BYTES:
            raise ValueError(f"{what}超过 {MAX_PREFIX_BYTES} 字节")


class FrameDecoder:
    """可迁移的增量帧解码器。

    典型用法::

        d = FrameDecoder()
        events = d.feed(chunk)          # 已成熟的事件，按序返回
        blob = d.snapshot()             # ≤512 字节，自包含
        d2 = FrameDecoder.restore(blob) # 新实例只拿到 blob + 余下输入
        more = d2.feed(rest)            # 不重发 blob 之前发布过的事件
    """

    __slots__ = ("_buf", "_need", "_ordinal", "_broken", "_error", "max_body",
                 "max_state")

    def __init__(self, max_body: int = MAX_BODY,
                 max_state: int = STATE_LIMIT) -> None:
        if not isinstance(max_body, int) or max_body < 0:
            raise ValueError("max_body 必须是非负整数")
        if not isinstance(max_state, int) or max_state < 1:
            raise ValueError("max_state 必须是正整数")
        self._buf = bytearray()   # 尚未消费的字节（半帧 / 半前缀）
        self._need = None         # None：长度前缀还没读完；否则为本帧正文长度
        self._ordinal = 0         # 下一个待分配序号
        self._broken = False
        self._error = None        # 进入错误态的原因
        self.max_body = max_body
        #: 恢复资料上限：留在手里的半帧必须能装进这么多字节。
        self.max_state = max_state

    # ------------------------------------------------------------------ 视图
    @property
    def ordinal(self) -> int:
        """下一个待分配序号（即已消费的帧数）。"""
        return self._ordinal

    #: 与 :attr:`ordinal` 同义，便于调用方阅读。
    next_index = ordinal

    @property
    def pending_bytes(self) -> int:
        """已收到但尚未组成完整帧的字节数。"""
        return len(self._buf)

    @property
    def pending(self) -> bool:
        """是否还有半帧挂在手里。"""
        return bool(self._buf) or self._need is not None

    @property
    def broken(self) -> bool:
        """是否已因帧边界不可确定而停止解析。"""
        return self._broken

    @property
    def error(self) -> "str | None":
        """进入错误态的原因；正常时为 ``None``。"""
        return self._error

    # ------------------------------------------------------------------ 输入
    def feed(self, data) -> list:
        """喂入任意分块的字节，返回本次新成熟的事件（可能为空列表）。"""
        if self._broken:
            raise RuntimeError("解码器已因协议错误进入不可用状态")
        if isinstance(data, str):
            raise TypeError("feed() 只接受 bytes/bytearray/memoryview")
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise TypeError("feed() 只接受 bytes/bytearray/memoryview")
        if isinstance(data, memoryview) and (data.ndim != 1 or data.itemsize != 1):
            data = data.cast("B")

        buf = self._buf
        buf += data
        events = []
        pos = 0
        end = len(buf)
        try:
            while True:
                need = self._need
                if need is None:
                    start = pos
                    val = 0
                    shift = 0
                    complete = False
                    while pos < end:
                        b = buf[pos]
                        pos += 1
                        val |= (b & 0x7F) << shift
                        if b < 0x80:
                            complete = True
                            break
                        shift += 7
                        if shift >= 7 * MAX_PREFIX_BYTES:
                            raise ProtocolError(
                                f"长度前缀超过 {MAX_PREFIX_BYTES} 字节，帧边界不可确定"
                            )
                    if not complete:
                        # 前缀被切开：回退游标，下次 feed 接着累积。
                        pos = start
                        break
                    if val > self.max_body:
                        raise ProtocolError(
                            f"帧正文长度 {val} 超过上限 {self.max_body}，拒绝继续缓冲"
                        )
                    need = val
                    self._need = val
                total = need + _CRC_TAIL
                if end - pos < total:
                    # 正文或 CRC 尾被切开：保留字节，等下一次 feed。
                    # 留在手里的半帧必须能装进恢复资料，否则不算"可迁移"。
                    kept = end - pos
                    if state_size_for(self._ordinal, need, kept) > self.max_state:
                        raise ProtocolError(
                            f"半帧 {kept} 字节，恢复资料会超过 "
                            f"{self.max_state} 字节上限"
                        )
                    break
                body = bytes(buf[pos:pos + need])
                (crc,) = struct.unpack_from("<I", buf, pos + need)
                pos += total
                self._need = None
                idx = self._ordinal
                self._ordinal = idx + 1
                if zlib.crc32(body) & 0xFFFFFFFF != crc:
                    events.append(["bad_crc", idx])
                else:
                    try:
                        sample = json.loads(body)["s"]
                    except (ValueError, TypeError, KeyError):
                        events.append(["bad_body", idx])
                    else:
                        events.append(["ok", idx, sample])
        except BaseException as exc:
            # 已消费的字节必须清掉，且该实例不再可用，避免重放幻影事件。
            if pos:
                del buf[:pos]
            self._broken = True
            self._error = f"{type(exc).__name__}: {exc}"
            raise

        if pos:
            del buf[:pos]
        return events

    # -------------------------------------------------------------- 迁移资料
    def snapshot(self) -> bytes:
        """序列化解析状态：版本 + 序号 + （半帧形态 + 半帧字节）。

        与已发布事件相关的字节在 :meth:`feed` 结束时即被丢弃，因此本资料
        天然满足"不重发"。资料大小 = 8 字节左右开销 + 未完成帧的字节数。
        """
        if self._broken:
            raise RuntimeError("解码器已因协议错误进入不可用状态，无法快照")
        out = bytearray()
        out.append(STATE_VERSION)
        out += _encode_varint(self._ordinal)
        if self._need is None:
            out.append(0)
        else:
            out.append(1)
            out += _encode_varint(self._need)
        out += _encode_varint(len(self._buf))
        out += self._buf
        return bytes(out)

    @classmethod
    def restore(cls, blob, max_body: int = MAX_BODY,
                max_state: int = STATE_LIMIT) -> "FrameDecoder":
        """从 :meth:`snapshot` 的资料重建解码器（不重发已发布事件）。"""
        if isinstance(blob, str) or not isinstance(
            blob, (bytes, bytearray, memoryview)
        ):
            raise TypeError("恢复资料必须是 bytes-like")
        blob = bytes(blob)
        if len(blob) < 4 or blob[0] != STATE_VERSION:
            raise ValueError("恢复资料版本或长度不合法")
        if len(blob) > max_state:
            raise ValueError(f"恢复资料 {len(blob)} 字节超过上限 {max_state}")
        i = 1
        try:
            ordinal, i = _decode_varint(blob, i, len(blob), "序号")
            tag = blob[i]
            i += 1
            if tag == 0:
                need = None
            elif tag == 1:
                need, i = _decode_varint(blob, i, len(blob), "帧长")
            else:
                raise ValueError(f"未知状态标签 {tag}")
            n, i = _decode_varint(blob, i, len(blob), "缓冲长度")
        except IndexError:
            raise ValueError("恢复资料被截断") from None
        if len(blob) - i != n:
            raise ValueError("恢复资料的缓冲长度与负载不符")
        raw = blob[i:]
        if need is None:
            if len(raw) > MAX_PREFIX_BYTES - 1:
                raise ValueError("半截长度前缀过长")
            if any(b < 0x80 for b in raw):
                raise ValueError("半截长度前缀不应含终止字节")
        else:
            if need > max_body:
                raise ValueError("恢复资料中的帧长超过上限")
            if len(raw) > need + _CRC_TAIL - 1:
                raise ValueError("缓冲字节数超出该帧应有余量（帧本应已完成）")
        d = cls(max_body=max_body, max_state=max_state)
        d._ordinal = ordinal
        d._need = need
        d._buf = bytearray(raw)
        return d

    def __repr__(self) -> str:  # pragma: no cover - 调试用
        return (
            f"FrameDecoder(ordinal={self._ordinal}, need={self._need}, "
            f"pending={len(self._buf)})"
        )


def decode_all(stream, max_body: int = MAX_BODY) -> "tuple[FrameDecoder, list]":
    """一次性解完 ``stream``，返回 ``(解码器, 事件列表)``。"""
    d = FrameDecoder(max_body=max_body)
    return d, d.feed(stream)