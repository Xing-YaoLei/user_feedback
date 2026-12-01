"""投递代理：积压、领取、确认、失败重投。

语义要点：
- 发布只入积压，不做筛选；筛选发生在领取（claim）时。
- 初次投递与失败/租约过期后的重新投递，都以**当次领取**快照的策略版本
  做筛选并生成正文视图；同一次领取内所有投递沿用同一个版本。
- 领取即建立租约；租约过期（由注入时钟判定）或显式 fail 后记录回到积压，
  下一次领取按届时最新的策略版本重新评估。
"""
from __future__ import annotations

import copy
from dataclasses import dataclass
from typing import Any, Mapping

from .clock import Clock, SystemClock
from .matching import build_view, record_matches
from .policy import PolicyStore, PolicyVersion

_BACKLOG = "backlog"
_LEASED = "leased"
_ACKED = "acked"


class ClaimError(Exception):
    """领取令牌或记录状态不合法。"""


@dataclass(frozen=True)
class Delivery:
    """一次投递：裁剪后的正文视图 + 投递次数。"""

    record_id: int
    attempt: int
    view: dict


@dataclass(frozen=True)
class Claim:
    """一次领取的结果，令牌绑定了当次的策略版本。"""

    token: str
    subscriber: str
    policy_version: int
    deliveries: tuple[Delivery, ...]


class _Record:
    __slots__ = ("record_id", "body", "attempt", "state", "lease_token", "lease_expires")

    def __init__(self, record_id: int, body: Mapping[str, Any]) -> None:
        self.record_id = record_id
        self.body = copy.deepcopy(dict(body))
        self.attempt = 0
        self.state = _BACKLOG
        self.lease_token: str | None = None
        self.lease_expires: float = 0.0


class Broker:
    def __init__(
        self,
        policies: PolicyStore,
        clock: Clock | None = None,
        lease_ttl: float = 30.0,
    ) -> None:
        self._policies = policies
        self._clock: Clock = clock if clock is not None else SystemClock()
        self._lease_ttl = float(lease_ttl)
        self._records: list[_Record] = []
        self._claim_seq = 0

    # ---- 发布 ----

    def publish(self, body: Mapping[str, Any]) -> int:
        """结构化正文进入积压，返回记录 id。筛选推迟到领取时。"""
        record = _Record(len(self._records), body)
        self._records.append(record)
        return record.record_id

    # ---- 领取 ----

    def claim(self, subscriber: str, limit: int | None = None) -> Claim:
        """以当前最新策略版本领取一批匹配记录。

        同一次领取只快照一次版本；版本在领取后即使被替换，
        也不影响本次已生成的投递。
        """
        policy = self._policies.current()
        self._claim_seq += 1
        token = f"claim-{self._claim_seq}"
        now = self._clock.now()

        self._sweep_expired(now)

        subscription = policy.subscription_for(subscriber)
        visible = policy.visible_for(subscriber)
        deliveries: list[Delivery] = []

        if subscription is not None:
            for record in self._records:
                if limit is not None and len(deliveries) >= limit:
                    break
                if record.state != _BACKLOG:
                    continue
                if not record_matches(subscription, record.body, visible):
                    continue
                record.state = _LEASED
                record.lease_token = token
                record.lease_expires = now + self._lease_ttl
                record.attempt += 1
                deliveries.append(
                    Delivery(
                        record_id=record.record_id,
                        attempt=record.attempt,
                        view=build_view(record.body, visible),
                    )
                )

        return Claim(
            token=token,
            subscriber=subscriber,
            policy_version=policy.version,
            deliveries=tuple(deliveries),
        )

    # ---- 确认 / 失败 ----

    def ack(self, token: str, record_id: int) -> None:
        record = self._leased_record(token, record_id)
        record.state = _ACKED
        record.lease_token = None

    def fail(self, token: str, record_id: int) -> None:
        """显式失败：记录立即回到积压，等待下一次领取按届时版本重投。"""
        record = self._leased_record(token, record_id)
        record.state = _BACKLOG
        record.lease_token = None

    # ---- 观测 ----

    def backlog_count(self) -> int:
        self._sweep_expired(self._clock.now())
        return sum(1 for r in self._records if r.state == _BACKLOG)

    def attempt_of(self, record_id: int) -> int:
        return self._records[record_id].attempt

    # ---- 内部 ----

    def _sweep_expired(self, now: float) -> None:
        for record in self._records:
            if record.state == _LEASED and record.lease_expires <= now:
                record.state = _BACKLOG
                record.lease_token = None

    def _leased_record(self, token: str, record_id: int) -> _Record:
        try:
            record = self._records[record_id]
        except IndexError:
            raise ClaimError(f"未知记录：{record_id}") from None
        if record.state != _LEASED or record.lease_token != token:
            raise ClaimError(
                f"记录 {record_id} 不在令牌 {token} 的租约下"
            )
        return record
