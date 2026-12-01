"""内容身份与字典块。

字典块是配置版本引用的最小资源单元。块的身份由其**规范内容**决定：
相同字典（与键的书写顺序无关）得到相同的 ``block_id``，因此两个配置版本
引用同一份字典内容时，在装载统计中天然只对应一个物理块、只计一次。

块的 ``size`` 是装载计费单位（字节、KiB、页或任意一致的整数权重），由
调用方按输入给出；未显式给出时，默认使用规范 JSON 的 UTF-8 字节数。
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Any, Mapping

#: 内容身份哈希使用的算法与摘要前缀长度（十六进制字符数）。
_HASH_ALGORITHM = "sha256"
_ID_DIGEST_CHARS = 16


def canonical_bytes(payload: Mapping[str, Any]) -> bytes:
    """把字典序列化为稳定的规范字节串。

    ``sort_keys=True`` 消除键顺序影响，紧凑分隔符消除空白影响，
    ``ensure_ascii=False`` 保证中文等字符按 UTF-8 稳定编码。
    """
    text = json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        default=str,
    )
    return text.encode("utf-8")


def content_hash(payload: Mapping[str, Any]) -> str:
    """返回字典规范内容的完整 sha256 十六进制摘要。"""
    return hashlib.new(_HASH_ALGORITHM, canonical_bytes(payload)).hexdigest()


def content_identity(payload: Mapping[str, Any], prefix: str = "blk") -> str:
    """根据字典内容生成稳定的块身份 id，形如 ``blk:0a1b2c3d4e5f6071``。

    相同内容（无论键顺序）必然得到同一 id；内容任何变化都会改变 id。
    """
    digest = content_hash(payload)[:_ID_DIGEST_CHARS]
    return f"{prefix}:{digest}"


@dataclass(frozen=True, slots=True)
class DictBlock:
    """一个按内容身份区分的字典块。

    Attributes:
        block_id: 块的内容身份；调用方也可使用服务端下发的显式 id。
        size: 装载计费大小（正整数或 0，单位需在一次规划内一致）。
        payload: 可选的实际字典数据（适配器/执行器可据此加载真实内容）。
        content_hash: 若由内容构造，则为完整内容摘要；否则为 ``None``。
    """

    block_id: str
    size: int
    payload: Mapping[str, Any] | None = None
    content_hash: str | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.block_id, str) or not self.block_id:
            raise ValueError("block_id 必须是非空字符串")
        if isinstance(self.size, bool) or not isinstance(self.size, int):
            raise TypeError(f"block {self.block_id!r} 的 size 必须是整数")
        if self.size < 0:
            raise ValueError(f"block {self.block_id!r} 的 size 不能为负: {self.size}")

    @classmethod
    def from_content(
        cls,
        payload: Mapping[str, Any],
        *,
        block_id: str | None = None,
        size: int | None = None,
        prefix: str = "blk",
    ) -> "DictBlock":
        """从字典内容构造块。

        - ``block_id`` 缺省时按内容哈希生成（内容身份）；
        - ``size`` 缺省时取规范 JSON 的 UTF-8 字节数；
        - 始终保留完整内容哈希以便审计。
        """
        raw = canonical_bytes(payload)
        digest = hashlib.new(_HASH_ALGORITHM, raw).hexdigest()
        bid = block_id or f"{prefix}:{digest[:_ID_DIGEST_CHARS]}"
        if size is None:
            size = len(raw)
        return cls(
            block_id=bid,
            size=size,
            payload=dict(payload),
            content_hash=digest,
        )
