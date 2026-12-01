"""策略模型：订阅规则、字段可见范围、版本化策略仓库。

- 订阅规则 = 若干子句（Clause）的 OR；子句 = 若干字段相等条件的 AND。
- 每个订阅方配置一组可读取的字段路径（visible fields）。
- 策略按版本注册，版本号严格递增；领取投递时快照当次版本。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Iterable, Mapping


@dataclass(frozen=True)
class FieldCondition:
    """字段相等条件：path 指向的值必须等于 equals。"""

    path: str
    equals: Any


@dataclass(frozen=True)
class Clause:
    """AND 子句：所有条件同时成立才命中。"""

    conditions: tuple[FieldCondition, ...]

    @classmethod
    def of(cls, *pairs: tuple[str, Any]) -> "Clause":
        """便捷构造：Clause.of(("kind", "order"), ("region", "cn"))"""
        return cls(tuple(FieldCondition(path, value) for path, value in pairs))


@dataclass(frozen=True)
class Subscription:
    """某个订阅方的一组独立子句，任一命中即匹配。"""

    subscriber: str
    clauses: tuple[Clause, ...]


@dataclass(frozen=True)
class PolicyVersion:
    """一次不可变的策略快照。

    subscriptions: 各订阅方的订阅规则。
    visible_fields: subscriber -> 可读取字段路径集合。
    """

    version: int
    subscriptions: tuple[Subscription, ...] = ()
    visible_fields: Mapping[str, frozenset[str]] = field(default_factory=dict)

    def subscription_for(self, subscriber: str) -> Subscription | None:
        for sub in self.subscriptions:
            if sub.subscriber == subscriber:
                return sub
        return None

    def visible_for(self, subscriber: str) -> frozenset[str]:
        return frozenset(self.visible_fields.get(subscriber, frozenset()))


class PolicyStore:
    """只增不改的版本化策略仓库，current() 永远返回最新版本。"""

    def __init__(self) -> None:
        self._versions: list[PolicyVersion] = []

    def register(self, policy: PolicyVersion) -> None:
        if self._versions and policy.version <= self._versions[-1].version:
            raise ValueError(
                f"策略版本必须严格递增：当前 {self._versions[-1].version}，"
                f"收到 {policy.version}"
            )
        self._versions.append(policy)

    def current(self) -> PolicyVersion:
        if not self._versions:
            raise LookupError("尚未注册任何策略版本")
        return self._versions[-1]

    def get(self, version: int) -> PolicyVersion:
        for p in self._versions:
            if p.version == version:
                return p
        raise LookupError(f"未知策略版本：{version}")
