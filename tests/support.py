"""测试共享工具：路径引导与固定世界装配。

所有临时数据都落在本工作区内（文件型测试使用 ``tests/`` 下的临时目录）。
"""

from __future__ import annotations

import sys
from datetime import datetime
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = TESTS_DIR.parent

# 无论以何种方式启动测试，都能导入项目根下的 broker_redeliver 包。
for _path in (str(PROJECT_ROOT), str(TESTS_DIR)):
    if _path not in sys.path:
        sys.path.insert(0, _path)

from broker_redeliver import ControllableClock, RedeliveryRequest, build_world  # noqa: E402
from broker_redeliver.factory import DEFAULT_CLOCK_START  # noqa: E402


def make_clock(start: datetime | None = None) -> ControllableClock:
    """构造固定起点的可控时钟（默认与演示场景同一时刻）。"""
    return ControllableClock(start or DEFAULT_CLOCK_START)


def make_world(*, clock: ControllableClock | None = None, **kwargs):
    """装配带三分支播种场景的世界；默认使用独立的固定可控时钟。"""
    return build_world(clock=clock or make_clock(), **kwargs)


def make_request(request_id: str, **kwargs) -> RedeliveryRequest:
    """构造测试用返投请求（默认操作人为 oncall-tester）。"""
    kwargs.setdefault("actor", "oncall-tester")
    return RedeliveryRequest(request_id=request_id, **kwargs)
