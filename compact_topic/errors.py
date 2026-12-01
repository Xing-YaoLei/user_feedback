"""压缩主题模块的异常类型。"""

from __future__ import annotations


class CompactTopicError(Exception):
    """所有压缩主题错误的基类。"""


class UnknownSubscriptionError(CompactTopicError):
    """订阅不存在（从未创建或已关闭）。"""


class SubscriptionClosedError(CompactTopicError):
    """订阅已经关闭，不能再读取或确认。"""


class OffsetOutOfRangeError(CompactTopicError):
    """订阅保存的序号已经落在被压缩掉的历史区间，必须重置。"""


class PersistenceError(CompactTopicError):
    """文件型存储在读写过程中失败。"""
