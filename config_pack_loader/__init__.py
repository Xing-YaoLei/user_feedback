"""配置客户端资源包加载模块（CODE-238）。

一个配置版本引用若干个“按内容身份区分”的字典块（:class:`DictBlock`）。
:func:`config_pack_loader.planner.plan_upgrade` 在有限装载上限下，给出从
当前启用版本切换到目标版本的**可执行加载顺序**（逐出 / 加载 / 切换）以及
全程峰值占用；空间不足或关键块仍被旧版本读者持有时，返回
:attr:`UpgradePlan.status == PlanStatus.BLOCKED` 的结果，列出需要释放的
读者引用，并保持当前启用版本不变。

典型用法见项目根目录 ``README.md``，或直接运行演示::

    python3 -m config_pack_loader

模块只依赖 Python 标准库。
"""

from __future__ import annotations

from .clock import Clock, FakeClock, SystemClock
from .errors import (
    CapacityExceeded,
    LoaderError,
    PlanningError,
    SwitchGateError,
)
from .identity import DictBlock, canonical_bytes, content_identity
from .model import (
    BlockHold,
    ConfigVersion,
    Operation,
    OpKind,
    PendingRelease,
    PlanStatus,
    UpgradePlan,
    UpgradeRequest,
)
from .planner import plan_upgrade
from .readers import ReaderLease, ReaderRegistry
from .report import render_plan
from .store import BlockStore, CatalogSource, ConfigClient, execute_plan

__all__ = [
    # 核心入口
    "plan_upgrade",
    "execute_plan",
    "ConfigClient",
    "BlockStore",
    "CatalogSource",
    # 领域模型
    "UpgradeRequest",
    "UpgradePlan",
    "PlanStatus",
    "Operation",
    "OpKind",
    "PendingRelease",
    "ConfigVersion",
    "DictBlock",
    "BlockHold",
    # 内容身份
    "content_identity",
    "canonical_bytes",
    # 读者租约与可控时钟
    "ReaderRegistry",
    "ReaderLease",
    "Clock",
    "SystemClock",
    "FakeClock",
    # 报告
    "render_plan",
    # 异常
    "LoaderError",
    "PlanningError",
    "CapacityExceeded",
    "SwitchGateError",
]

__version__ = "1.0.0"
