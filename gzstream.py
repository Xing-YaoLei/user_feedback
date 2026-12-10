"""
gzstream.py — 拼接 gzip 成员的流式、可迁移读取器（仅用 Python 3.11 标准库）。

设计要点
========
* 一条物理流由多个 gzip 成员顺序拼接而成（RFC 1952）。每个成员解压出一行
  JSON，一个成员 = 一条可发布追踪事件。
* 一个成员即使 DEFLATE 正文已经能解压出合法 JSON，也必须等它的 8 字节尾部
  （CRC32 + ISIZE）全部到达且校验通过后才“成熟”，才发布该事件。下一个成员
  是否已开始与当前成员的成熟无关。
* 成员边界与网络切块无关：读取器把“尚未提交的字节”缓存在内部，字节按原序
  只被解析一次，事件按原序只发布一次。
* 迁移恢复：读取器只在成员边界处推进已提交偏移；恢复资料只包含“当前未提交
  的那一段前缀”（本题每个成员约 50 字节，序列化后远小于 256 字节上限）。
  新实例凭该资料 + 余下输入即可重建全部解析状态；已发布事件由下游保留，
  绝不重发。
* 损坏成员（解压失败 / CRC 错 / ISIZE 错 / 头非法）一律抛 GzipStreamError
  终止，不发布该成员的 JSON；此前已发布的成员不受影响。

解析在每次 feed 时从缓冲区起点重新跑一个全新的 raw-DEFLATE 解压对象，因此
恢复后与不迁移的实例面对相同字节时，得到逐字节相同的提交边界（确定性）。
"""

from __future__ import annotations

import json
import struct
import zlib

__all__ = ["GzipStreamError", "GzipStreamReader", "encode_snapshot", "decode_snapshot"]

# gzip 头部常量
_MAGIC = b"\x1f\x8b"
_CM_DEFLATE = 8
_FLG_FTEXT = 1
_FLG_FHCRC = 2
_FLG_FEXTRA = 4
_FLG_FNAME = 8
_FLG_FCOMMENT = 16

# 快照序列化的版本标记
_SNAP_VERSION = 1


class GzipStreamError(Exception):
    """成员损坏或流非法时抛出的终止性错误。读取器随后不可再用。"""


def _u16(buf: bytes, pos: int) -> int:
    return struct.unpack_from("<H", buf, pos)[0]


def _parse_header(buf: bytes, pos: int) -> int:
    """从 buf[pos:] 解析 gzip 头部，返回头部之后（DEFLATE 正文起点）的偏移。

    头部不完整返回 -1；头部非法抛 GzipStreamError。
    """
    n = len(buf)
    if n - pos < 10:
        return -1
    if buf[pos:pos + 2] != _MAGIC:
        raise GzipStreamError("非法 gzip 魔数")
    if buf[pos + 2] != _CM_DEFLATE:
        raise GzipStreamError("不支持的压缩方法（仅支持 DEFLATE）")
    flg = buf[pos + 3]
    p = pos + 10

    if flg & _FLG_FEXTRA:
        if n - p < 2:
            return -1
        xlen = _u16(buf, p)
        p += 2
        if n - p < xlen:
            return -1
        p += xlen

    if flg & _FLG_FNAME:  # NUL 结尾字符串
        while True:
            if p >= n:
                return -1
            if buf[p] == 0:
                p += 1
                break
            p += 1

    if flg & _FLG_FCOMMENT:  # NUL 结尾字符串
        while True:
            if p >= n:
                return -1
            if buf[p] == 0:
                p += 1
                break
            p += 1

    if flg & _FLG_FHCRC:  # 2 字节 CRC16
        if n - p < 2:
            return -1
        p += 2

    return p


def _varint(n: int) -> bytes:
    out = bytearray()
    while n >= 128:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    out.append(n)
    return bytes(out)


def _read_varint(buf: bytes, pos: int) -> tuple[int, int]:
    shift = 0
    value = 0
    while True:
        if pos >= len(buf):
            raise ValueError("快照截断：varint 不完整")
        b = buf[pos]
        pos += 1
        value |= (b & 0x7F) << shift
        if not (b & 0x80):
            return value, pos
        shift += 7
        if shift > 63:
            raise ValueError("快照 varint 越界")


class GzipStreamReader:
    """流式拼接 gzip 读取器。

    事件以 (seq, value) 形式发布，seq 是跨成员、跨波次的整流连续序号（从 0
    开始），value 是成员正文解压后解析出的 JSON 值。
    """

    def __init__(self, on_event=None, on_commit=None) -> None:
        self._buf = b""       # 尚未提交（未形成完整成员）的字节前缀
        self._base = 0        # 已提交字节数（缓冲区之前的流偏移）
        self._next_seq = 0    # 下一个要发布的事件序号
        self._failed = False
        # on_event(seq, value, boundary)：每成熟一个成员立即触发，boundary 为
        #   该成员在流中的绝对末偏移。即便随后的成员损坏导致 feed 抛错，此前
        #   已触发的事件也已交付（“先前发布的完整成员继续有效”）。
        # on_commit(boundary)：仅提交边界的便捷回调。
        self.on_event = on_event
        self.on_commit = on_commit

    # ------------------------------------------------------------------ #
    # 核心喂入
    # ------------------------------------------------------------------ #
    def feed(self, chunk: bytes) -> list:
        """喂入任意分块的一段字节，返回本次新成熟的事件列表。

        每个事件为 (seq, value)。输入仍开放而上游停顿时，调用方可随时读取
        已返回的成熟事件；欠发 0 项、多发 0 项由“仅在尾部校验通过后发布”
        这一规则保证。
        """
        if self._failed:
            raise GzipStreamError("读取器已因成员损坏终止")
        if not chunk:
            return []
        if not isinstance(chunk, (bytes, bytearray, memoryview)):
            raise TypeError("feed 仅接受 bytes-like 输入")
        self._buf += bytes(chunk)

        events: list = []
        try:
            while True:
                consumed = self._try_one_member(events)
                if consumed <= 0:
                    break
                self._base += consumed
                self._buf = self._buf[consumed:]
                # 此刻 _base 即刚成熟成员在流中的绝对末偏移
                if self.on_commit is not None:
                    self.on_commit(self._base)
                if self.on_event is not None:
                    seq, value = events[-1]
                    self.on_event(seq, value, self._base)
        except GzipStreamError:
            # 损坏成员终止并向上抛错；同一批中更早成熟、已通过校验的成员事件
            # 已追加进 events 且已逐事件触发回调，调用方在异常抛出前即可取得，
            # 从而满足“先前发布的完整成员继续有效、损坏成员不发布 JSON”。
            raise
        return events

    def _try_one_member(self, events: list) -> int:
        """尝试从缓冲区起点解析一个完整成员。

        返回本次消耗的字节数；0 表示数据尚不完整，需要更多字节。
        成员损坏时抛 GzipStreamError。
        """
        buf = self._buf
        body_start = _parse_header(buf, 0)
        if body_start < 0:
            return 0  # 头部未到齐

        # raw DEFLATE（wbits=-15）。每次从当前前缀重新跑，保证确定性。
        dec = zlib.decompressobj(-15)
        try:
            plain = dec.decompress(buf[body_start:])
        except zlib.error as exc:  # 损坏的 DEFLATE 数据
            self._failed = True
            raise GzipStreamError("DEFLATE 解压失败：%s" % exc) from exc

        if not dec.eof:
            # 正文流尚未结束 -> 一定缺字节，等待更多输入
            return 0

        # dec.unused_data 为正文结束标记之后的全部字节（尾部 + 后续成员）
        tail = dec.unused_data
        if len(tail) < 8:
            return 0  # 8 字节尾部尚未全部到达：成员还不成熟

        body_end = len(buf) - len(tail)
        crc_stored, isize_stored = struct.unpack_from("<II", tail, 0)

        crc_calc = zlib.crc32(plain) & 0xFFFFFFFF
        if crc_calc != crc_stored:
            self._failed = True
            raise GzipStreamError(
                "成员 #%d CRC32 校验失败（存储=%08x 计算=%08x）"
                % (self._next_seq, crc_stored, crc_calc)
            )
        if (len(plain) & 0xFFFFFFFF) != isize_stored:
            self._failed = True
            raise GzipStreamError(
                "成员 #%d ISIZE 校验失败（存储=%d 实际=%d）"
                % (self._next_seq, isize_stored, len(plain))
            )

        # 尾部完整且校验通过：成员成熟，发布事件（只此一次）
        try:
            value = json.loads(plain.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._failed = True
            raise GzipStreamError("成员正文不是合法 UTF-8/JSON：%s" % exc) from exc

        events.append((self._next_seq, value))
        self._next_seq += 1
        member_len = body_end + 8
        return member_len

    # ------------------------------------------------------------------ #
    # 迁移与恢复
    # ------------------------------------------------------------------ #
    def snapshot(self) -> bytes:
        """生成可序列化恢复资料（bytes）。

        布局：version(1) | varint(next_seq) | varint(base) |
              u16be(buf_len) | buf
        内含重建解析所需的全部状态（未提交前缀 + 已提交偏移 + 下一个序号）。
        """
        if self._failed:
            raise GzipStreamError("读取器已终止，无法生成恢复资料")
        if len(self._buf) > 0xFFFF:
            raise GzipStreamError("未提交前缀超出快照 u16 长度上限")
        return (
            bytes([_SNAP_VERSION])
            + _varint(self._next_seq)
            + _varint(self._base)
            + struct.pack(">H", len(self._buf))
            + self._buf
        )

    @classmethod
    def restore(cls, blob: bytes) -> "GzipStreamReader":
        """仅凭恢复资料构造一个等价的新读取器。"""
        r = cls()
        next_seq, base, buf = decode_snapshot(blob)
        r._next_seq = next_seq
        r._base = base
        r._buf = buf
        return r

    # ------------------------------------------------------------------ #
    # 观测
    # ------------------------------------------------------------------ #
    @property
    def committed_offset(self) -> int:
        """已提交（已完整发布的成员覆盖到）的流字节偏移。"""
        return self._base

    @property
    def buffered(self) -> int:
        """内部缓存的未提交字节数。"""
        return len(self._buf)

    @property
    def next_seq(self) -> int:
        return self._next_seq

    @property
    def failed(self) -> bool:
        return self._failed


def encode_snapshot(reader: GzipStreamReader) -> bytes:
    """函数式快照封装。"""
    return reader.snapshot()


def decode_snapshot(blob: bytes) -> tuple[int, int, bytes]:
    """解析恢复资料 -> (next_seq, base, 未提交前缀)。"""
    if not isinstance(blob, (bytes, bytearray)):
        raise TypeError("恢复资料必须是 bytes")
    blob = bytes(blob)
    if len(blob) < 1 or blob[0] != _SNAP_VERSION:
        raise ValueError("无法识别的快照版本")
    pos = 1
    next_seq, pos = _read_varint(blob, pos)
    base, pos = _read_varint(blob, pos)
    if len(blob) - pos < 2:
        raise ValueError("快照截断：缺少 buf 长度")
    buf_len = struct.unpack_from(">H", blob, pos)[0]
    pos += 2
    if len(blob) - pos != buf_len:
        raise ValueError("快照长度与内嵌前缀长度不一致")
    return next_seq, base, blob[pos:pos + buf_len]
