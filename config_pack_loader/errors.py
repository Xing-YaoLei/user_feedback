"""模块内统一的异常类型。"""

from __future__ import annotations


class LoaderError(RuntimeError):
    """资源包加载模块的基础异常。"""


class PlanningError(LoaderError):
    """输入不合法或对不可执行的计划（如 BLOCKED 计划）请求执行。"""


class CapacityExceeded(LoaderError):
    """执行加载操作后驻留总量超过装载上限。"""


class SwitchGateError(LoaderError):
    """切换门禁未满足：目标版本所需块尚未全部就绪。"""
