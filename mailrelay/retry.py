"""临时拒绝后的等待时点策略。

优先级：远端回执自带的 ``retry_after``（各地址自己的等待时点）
优先；没有给出时才用这里的策略按“该地址第几次尝试”计算退避。
策略必须是确定性的（不使用随机数），保证测试可重复。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Protocol


class RetryDelayPolicy(Protocol):
    """根据地址、已尝试次数和远端建议值计算等待秒数。"""

    def delay_seconds(self, *, address: str, attempt_number: int, suggested: float | None) -> float:
        ...


@dataclass(frozen=True)
class FixedDelay:
    """固定等待 ``delay`` 秒（忽略尝试次数与远端建议之外的因素）。"""

    delay: float = 1.0

    def delay_seconds(self, *, address: str, attempt_number: int, suggested: float | None) -> float:
        return max(0.0, float(self.delay))


@dataclass(frozen=True)
class ExponentialBackoff:
    """指数退避：``base * factor ** (attempt_number - 1)``，封顶 ``max_delay``。"""

    base_delay: float = 1.0
    factor: float = 2.0
    max_delay: float = 300.0

    def delay_seconds(self, *, address: str, attempt_number: int, suggested: float | None) -> float:
        exponent = max(0, int(attempt_number) - 1)
        delay = float(self.base_delay) * (float(self.factor) ** exponent)
        return min(float(self.max_delay), max(0.0, delay))


# 也允许直接传一个可调用对象：(address, attempt_number, suggested) -> seconds
RetryDelayFn = Callable[[str, int, float | None], float]

DEFAULT_RETRY_POLICY: RetryDelayPolicy = ExponentialBackoff()


def resolve_delay(
    policy: "RetryDelayPolicy | RetryDelayFn | None",
    address: str,
    attempt_number: int,
    suggested: float | None,
) -> float:
    """统一计算某地址本次临时拒绝后的等待秒数。

    远端显式给出的 ``suggested``（``retry_after``）是该地址的等待时点，
    具有最高优先级；否则交给策略/可调用对象；都没有则用默认指数退避。
    """
    if suggested is not None:
        return max(0.0, float(suggested))
    if policy is None:
        return DEFAULT_RETRY_POLICY.delay_seconds(
            address=address, attempt_number=attempt_number, suggested=None
        )
    if callable(policy) and not hasattr(policy, "delay_seconds"):
        return max(0.0, float(policy(address, attempt_number, None)))
    return max(0.0, float(policy.delay_seconds(  # type: ignore[union-attr]
        address=address, attempt_number=attempt_number, suggested=None
    )))
