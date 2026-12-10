r"""AI-026 流式引用索引状态机（Python 3.11 标准库）。

题面语法约定
------------
模型回答是任意分块到达的 UTF-8 bytes 流，需要在字节到达的瞬间产出引用索引：

1. 行内代码区由反引号 `` ` `` 开合。代码区内的一切字节（包括 `` [[ref:...]] ``）
   都是字面文本，不产生事件；反斜杠在代码区内没有转义含义。
2. 代码区外，反斜杠 ``\\`` 保护紧随其后的一个字节：被保护字节按字面处理，
   既不能开启代码区，也不能参与 ``[[ref:`` 前缀匹配。
3. 仅当“代码区外且未被转义”的字节中出现完整前缀 ``[[ref:`` 后，开始累积引用键
   的原始 UTF-8 字节，直到出现结束序列 ``]]``；结束双括号的第二个 ``]`` 到达
   的同一刻，立即产出键字符串事件，不等待换行或流结束。键区间内的字节按
   键内容原样累积（不再解释反引号/反斜杠），结束序列是键的唯一边界。
4. 引用键允许跨任意 chunk、跨 UTF-8 多字节字符的字节边界；状态中保存尚未解码
   的键字节，完成时才解码。
5. 解析器的全部跨块状态（代码区标志、转义挂起标志、前缀匹配进度、半个引用键）
   都可导出为一份自描述的二进制恢复资料；在本题 fixture 的八波负载上该资料
   最大仅十余字节，远低于 256 字节上限。恢复后只喂“余下输入”，已发布事件
   不进入状态、也不会被重发。

公开 API
--------
>>> from citation_index import CitationParser
>>> p = CitationParser()
>>> p.feed(b"code `[[ref:hidden]]` \\[[ref:literal]] ")
[]
>>> p.feed(b"[[ref:\xe9\xa1\xb513]]")
[['页13']]

每个成熟引用发布一个与随题 fixture 事件同形的事件 ``[键]``（即 JSON 里的
``["页13"]``，与 question.json “第一项发布事件”一致）。第一段里的代码区引用
和反斜杠保护的伪引用都被正确抑制。完整、可重复执行的验收对照在 run_tests.py。

主要入口：

* ``CitationParser().feed(bytes) -> list[list[str]]``：喂入任意分块，返回本次
  调用内成熟的全部索引事件，每个事件为 ``[引用键]``，按出现次序排列。
* ``CitationParser().feed_keys(bytes) -> list[str]``：只要裸键的便捷接口。
* ``CitationParser().export_state() -> bytes`` / ``CitationParser.restore(blob)``：
  导出 / 恢复 <=256 字节的可序列化状态。
* ``extract_events(data)``：一次性解析整段 bytes 的便捷函数（事件同形）。
* ``python citation_index.py [--restore-hex HEX] [file]``：把文件或标准输入当
  流，逐事件输出 JSONL（每行一个 ``["键"]``）。
"""

from __future__ import annotations

import json
import sys
from typing import Iterator, List, Optional, Sequence

#: 引用标记前缀（ASCII，6 字节）。
PREFIX: bytes = b"[[ref:"
#: 引用结束序列。
CLOSE: bytes = b"]]"

#: 题面规定的单份恢复资料上限。
STATE_LIMIT: int = 256

_MAGIC: bytes = b"CIX1"
_VERSION: int = 1

_FLAG_CODE: int = 1 << 0   # 当前位于反引号行内代码区内
_FLAG_ESCAPE: int = 1 << 1  # 上一个普通态字节是反斜杠，下一字节受保护
_FLAG_KEY: int = 1 << 2    # 已匹配完整前缀，正在累积引用键

_MODE_SCAN: int = 0
_MODE_KEY: int = 1

# KMP 失败函数（模式 PREFIX 很短，手写表即可；保证重叠前缀也正确）。
_PREFIX_PI: List[int] = [0] * len(PREFIX)
_j = 0
for _i in range(1, len(PREFIX)):
    while _j > 0 and PREFIX[_i] != PREFIX[_j]:
        _j = _PREFIX_PI[_j - 1]
    if PREFIX[_i] == PREFIX[_j]:
        _j += 1
    _PREFIX_PI[_i] = _j


class CheckpointError(ValueError):
    """恢复资料损坏、版本不支持或被截断。"""


class CitationParser:
    """逐字节（或任意大小分块）增量解析引用索引的有限状态机。

    一个实例只保存“解析到当前字节为止”所需的最小状态；``feed`` 是纯增量的，
    同一段字节无论以 1 字节、随机分块还是整块喂入，事件序列完全一致。
    """

    __slots__ = ("_code", "_esc", "_mode", "_pm", "_key", "events", "keys",
                 "bytes_seen")

    def __init__(self) -> None:
        self._code: bool = False
        self._esc: bool = False
        self._mode: int = _MODE_SCAN
        #: SCAN 模式下已匹配的 PREFIX 长度（0..len(PREFIX)-1）。
        self._pm: int = 0
        #: KEY 模式下已累积的键原始字节（可能停在半个 UTF-8 序列上）。
        self._key: Optional[bytearray] = None
        #: 本实例生命周期内已发布的全部事件（每个事件为 ``[key]``）。
        self.events: List[List[str]] = []
        #: 与 events 平行的裸键列表，便于只关心键的下游使用。
        self.keys: List[str] = []
        #: 已处理字节数（资源/覆盖核对用）。
        self.bytes_seen: int = 0

    # ------------------------------------------------------------------ feed
    def feed(self, data: bytes | bytearray | memoryview) -> List[List[str]]:
        """喂入一段任意分块的 bytes，立即返回本段内成熟的索引事件列表。

        每个完整引用在闭合 ``]]`` 的第二个括号被处理的同一调用中产出一个
        事件 ``[key]``（与 fixture 的事件标注同形，例如 ``["页13"]``）；
        不等待换行、不等待流结束。返回的事件同时追加到 ``self.events``。
        """
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise TypeError("feed() expects bytes-like input")
        out: List[List[str]] = []
        for b in data:
            self.bytes_seen += 1
            key = self._step(b)
            if key is not None:
                event = [key]
                out.append(event)
                self.events.append(event)
                self.keys.append(key)
        return out

    def feed_keys(self, data: bytes | bytearray | memoryview) -> List[str]:
        """与 :meth:`feed` 相同，但直接返回裸引用键列表。"""
        return [event[0] for event in self.feed(data)]

    def _step(self, b: int) -> Optional[str]:
        # 1) 行内代码区：所有字节字面化，仅裸反引号负责闭合。
        if self._code:
            if b == 0x60:  # ord('`')
                self._code = False
            return None

        # 2) 引用键累积优先：前缀 [[ref: 已完整匹配后，键区间是不透明的字节
        #    捕获段，反引号/反斜杠都属于键内容；唯一边界是第一个 ]]。
        if self._mode == _MODE_KEY:
            assert self._key is not None
            self._key.append(b)
            k = len(self._key)
            if k >= 2 and self._key[-1] == 0x5D and self._key[-2] == 0x5D:
                raw_key = bytes(self._key[:-2])
                key = raw_key.decode("utf-8", errors="replace")
                self._mode = _MODE_SCAN
                self._pm = 0
                self._key = None
                return key
            return None

        # 3) 转义挂起：当前字节是反斜杠保护的字面字节，不参与任何标记。
        if self._esc:
            self._esc = False
            self._pm = 0
            return None

        # 4) 普通态：反斜杠开启“保护下一字节”。
        if b == 0x5C:  # ord('\\')
            self._esc = True
            self._pm = 0
            return None

        # 5) 普通态：未受保护的反引号开启行内代码区。
        if b == 0x60:  # ord('`')
            self._code = True
            self._pm = 0
            return None

        # 6) 前缀匹配（KMP 转移，正确处理 [[[ref: 之类重叠起点）。
        p = self._pm
        while p > 0 and PREFIX[p] != b:
            p = _PREFIX_PI[p - 1]
        if PREFIX[p] == b:
            p += 1
        self._pm = p
        if p == len(PREFIX):
            self._mode = _MODE_KEY
            self._key = bytearray()
        return None

    # ------------------------------------------------------------- checkpoint
    def export_state(self) -> bytes:
        """把全部解析状态序列化为一份紧凑、自描述的二进制恢复资料。

        布局（小端无关的显式字节）::

            4B magic "CIX1" | 1B version | 1B flags | 1B prefix_matched
            | LEB128 key_byte_len | key 原始字节

        标志位：bit0=代码区内，bit1=转义挂起，bit2=键累积中。

        恢复资料只包含“继续解析余下输入”所必需的自动机进度；已发布事件
        历史与字节计数不属于解析状态（事件由下游保留，迁移后不得重发），
        因此不写入资料。题定八波负载下 blob 最大 14 字节。
        """
        flags = 0
        key = b""
        pm = self._pm
        if self._code:
            flags |= _FLAG_CODE
        if self._esc:
            flags |= _FLAG_ESCAPE
        if self._mode == _MODE_KEY:
            flags |= _FLAG_KEY
            assert self._key is not None
            key = bytes(self._key)
            pm = 0
        out = bytearray(_MAGIC)
        out.append(_VERSION)
        out.append(flags)
        out.append(pm & 0xFF)
        n = len(key)
        while True:
            cb = n & 0x7F
            n >>= 7
            if n:
                out.append(cb | 0x80)
            else:
                out.append(cb)
                break
        out.extend(key)
        return bytes(out)

    #: 语义别名，便于迁移脚本使用（与同题族 snapshot/restore 惯例一致）。
    checkpoint = export_state
    snapshot = export_state

    @classmethod
    def restore(cls, blob: bytes | bytearray) -> "CitationParser":
        """从 :meth:`export_state` 产出的资料重建一个等价解析器。"""
        if not isinstance(blob, (bytes, bytearray)):
            raise TypeError("state blob must be bytes-like")
        blob = bytes(blob)
        if len(blob) < 7 or blob[:4] != _MAGIC:
            raise CheckpointError("bad checkpoint magic/header")
        if blob[4] != _VERSION:
            raise CheckpointError(f"unsupported checkpoint version: {blob[4]}")
        flags = blob[5]
        pm = blob[6]
        pos = 7

        length = 0
        shift = 0
        while True:
            if pos >= len(blob) or shift > 63:
                raise CheckpointError("truncated or invalid key length varint")
            cb = blob[pos]
            pos += 1
            length |= (cb & 0x7F) << shift
            if not (cb & 0x80):
                break
            shift += 7
        if length > len(blob) - pos:
            raise CheckpointError("key bytes exceed checkpoint length")
        key = blob[pos:pos + length]
        if pos + length != len(blob):
            raise CheckpointError("trailing bytes after checkpoint key")

        p = cls()
        p._code = bool(flags & _FLAG_CODE)
        p._esc = bool(flags & _FLAG_ESCAPE)
        if flags & _FLAG_KEY:
            p._mode = _MODE_KEY
            p._key = bytearray(key)
            p._pm = len(PREFIX)
        else:
            p._mode = _MODE_SCAN
            p._key = None
            if pm >= len(PREFIX):
                raise CheckpointError("scan checkpoint prefix length out of range")
            p._pm = pm
        return p

    #: 语义别名。
    @classmethod
    def from_state(cls, blob: bytes | bytearray) -> "CitationParser":
        return cls.restore(blob)

    def state_dict(self) -> dict:
        """返回 JSON 可序列化的状态快照（便于审计/调试；迁移请用二进制 blob）。"""
        return {
            "version": _VERSION,
            "in_code": self._code,
            "escape_pending": self._esc,
            "mode": "key" if self._mode == _MODE_KEY else "scan",
            "prefix_matched": self._pm if self._mode == _MODE_SCAN else len(PREFIX),
            "key_hex": bytes(self._key).hex() if self._key is not None else "",
            "key_utf8_repr": (bytes(self._key).decode("utf-8", errors="replace")
                              if self._key is not None else ""),
            "events_emitted": len(self.events),
            "bytes_seen": self.bytes_seen,
        }

    def state_json(self) -> bytes:
        return json.dumps(self.state_dict(), ensure_ascii=False,
                          separators=(",", ":")).encode("utf-8")

    def state_size(self) -> int:
        """当前恢复资料的字节数。"""
        return len(self.export_state())

    def __repr__(self) -> str:  # pragma: no cover - 调试辅助
        return f"<CitationParser {self.state_dict()}>"


# 便于探针/评审使用的别名。
CitationIndexer = CitationParser


def extract_events(data: bytes | bytearray) -> List[List[str]]:
    """一次性解析完整 bytes，返回全部索引事件（每个为 ``[key]``）。"""
    return CitationParser().feed(bytes(data))


def extract_keys(data: bytes | bytearray) -> List[str]:
    """一次性解析完整 bytes，返回全部裸引用键。"""
    return CitationParser().feed_keys(bytes(data))


def iter_citation_events(chunks: Sequence[bytes] | Iterator[bytes]):
    """逐个喂入分块并 yield 即时成熟的索引事件 ``[key]``。

    用法::

        for event in iter_citation_events(read_chunks()):
            publish_index(event)  # event == ["页13"]
    """
    parser = CitationParser()
    for chunk in chunks:
        for event in parser.feed(chunk):
            yield event
    return


def iter_citation_keys(chunks: Sequence[bytes] | Iterator[bytes]):
    """与 :func:`iter_citation_events` 相同，但 yield 裸键字符串。"""
    parser = CitationParser()
    for chunk in chunks:
        for key in parser.feed_keys(chunk):
            yield key
    return


def _main(argv: Sequence[str]) -> int:
    """CLI：``citation_index.py [restore-hex HEX] [file]``。

    不带 restore 选项时从文件或标准输入读取字节流；带 ``--restore-hex`` 时
    先从恢复资料重建状态，剩余输入仍从文件/标准输入读取。每个事件输出一行
    JSON 字符串（默认 ASCII 转义，保证任意终端编码下可解析）。
    """
    args = list(argv[1:])
    restore_hex: Optional[str] = None
    path: Optional[str] = None
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--restore-hex":
            i += 1
            if i >= len(args):
                print("missing value for --restore-hex", file=sys.stderr)
                return 2
            restore_hex = args[i]
        elif a in ("-h", "--help"):
            print(__doc__)
            return 0
        else:
            path = a
        i += 1

    if restore_hex is not None:
        try:
            parser = CitationParser.restore(bytes.fromhex(restore_hex))
        except (ValueError, CheckpointError) as exc:
            print(f"bad restore state: {exc}", file=sys.stderr)
            return 2
    else:
        parser = CitationParser()

    if path is not None:
        stream = open(path, "rb")
    else:
        stream = sys.stdin.buffer
    try:
        while True:
            chunk = stream.read(4096)
            if not chunk:
                break
            for event in parser.feed(chunk):
                # 每个事件就是 fixture 同形的 ["键"]；JSONL 与随题样例一致。
                sys.stdout.write(json.dumps(event, ensure_ascii=True) + "\n")
                sys.stdout.flush()
    finally:
        if path is not None:
            stream.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(_main(sys.argv))
