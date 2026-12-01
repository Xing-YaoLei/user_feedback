"""装配与演示场景工厂。

:func:`build_world` 用一组内存适配器 + 可控时钟装配出完整的返投世界，
并默认播种题面示例场景：

* 一次发布 ``PUB-ORDER-223`` 派给三条分支：
  风控（已送达）、通知（失败，原因 ``DOWNSTREAM_TIMEOUT``）、
  对账（失败，同一原因）；
* 值班按原因检索得到两条死信，选择通知分支返投；
* 所有组件都可替换为 JSON 文件存储或自定义适配器。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .clock import ControllableClock, Clock, SystemClock
from .domain import (
    DeliveryRecord,
    DeliveryStatus,
    FailureInfo,
    Subscription,
    SubscriptionState,
)
from .json_store import JsonReceiptStore
from .memory import (
    InMemoryAutoRetryRegistry,
    InMemoryQueueRegistry,
    InMemoryReceiptStore,
    InMemoryRecordStore,
    InMemorySubscriptionDirectory,
    RecordingBroker,
)
from .ports import ReceiptRepository
from .service import RedeliveryService

#: 演示/测试统一使用的固定时钟起点（UTC），保证所有时间断言可重复。
DEFAULT_CLOCK_START = datetime(2026, 12, 2, 10, 0, 0, tzinfo=timezone.utc)

PUBLISH_ID = "PUB-ORDER-223"
TOPIC = "order.created"
PAYLOAD: dict[str, Any] = {
    "order_id": "ORD-223",
    "amount_cents": 12800,
    "currency": "CNY",
    "buyer_id": "buyer-7788",
}
FAILURE_CAUSE_TIMEOUT = "DOWNSTREAM_TIMEOUT"

#: 三条分支的静态描述：key -> (稳定订阅 ID, 展示名, 队列别名, 物理队列, 记录 ID)
BRANCHES: dict[str, dict[str, str]] = {
    "risk": {
        "subscription_id": "sub-risk-001",
        "display_name": "风控分支",
        "queue_alias": "queue.risk.main",
        "queue": "q.risk.main",
        "record_id": "dr-risk-001",
    },
    "notify": {
        "subscription_id": "sub-notify-001",
        "display_name": "通知分支",
        "queue_alias": "queue.notify.main",
        "queue": "q.notify.main",
        "record_id": "dr-notify-001",
        "failure_id": "flt-notify-001",
    },
    "settle": {
        "subscription_id": "sub-settle-001",
        "display_name": "对账分支",
        "queue_alias": "queue.settle.main",
        "queue": "q.settle.main",
        "record_id": "dr-settle-001",
        "failure_id": "flt-settle-001",
    },
}


@dataclass
class FanoutScenario:
    """三分支扇出示例的全部关键引用，方便测试与演示取数。"""

    publish_id: str = PUBLISH_ID
    topic: str = TOPIC
    payload: dict[str, Any] = field(default_factory=lambda: dict(PAYLOAD))
    records: dict[str, DeliveryRecord] = field(default_factory=dict)
    subscriptions: dict[str, Subscription] = field(default_factory=dict)
    aliases: dict[str, str] = field(default_factory=dict)
    queues: dict[str, str] = field(default_factory=dict)

    def record(self, branch: str) -> DeliveryRecord:
        return self.records[branch]

    def subscription_id(self, branch: str) -> str:
        return BRANCHES[branch]["subscription_id"]


@dataclass
class BrokerWorld:
    """一次装配好的返投世界（服务 + 全部适配器 + 播种场景）。"""

    clock: Clock
    records: InMemoryRecordStore
    subscriptions: InMemorySubscriptionDirectory
    queues: InMemoryQueueRegistry
    retries: InMemoryAutoRetryRegistry
    broker: RecordingBroker
    receipts: ReceiptRepository
    service: RedeliveryService
    scenario: FanoutScenario | None = None


def build_world(
    *,
    clock: Clock | None = None,
    receipt_store: ReceiptRepository | None = None,
    journal_path: str | Path | None = None,
    fail_with: Exception | None = None,
    seed: bool = True,
) -> BrokerWorld:
    """装配一个可直接调用的 :class:`BrokerWorld`。

    :param clock: 注入时钟；默认使用固定起点的 :class:`ControllableClock`。
    :param receipt_store: 自定义回执存储；默认内存存储，传
        :class:`JsonReceiptStore` 可落盘。
    :param journal_path: 录制 Broker 的 JSONL 发送日志路径（可选）。
    :param fail_with: 让录制 Broker 每次发送抛出的异常（用于投递失败分支测试）。
    :param seed: 是否播种三分支扇出示例。
    """
    clock = clock or ControllableClock(DEFAULT_CLOCK_START)
    records = InMemoryRecordStore()
    subscriptions = InMemorySubscriptionDirectory()
    queues = InMemoryQueueRegistry()
    retries = InMemoryAutoRetryRegistry(clock=clock)
    broker = RecordingBroker(fail_with=fail_with, journal_path=journal_path)
    receipts = receipt_store or InMemoryReceiptStore()

    service = RedeliveryService(
        records=records,
        subscriptions=subscriptions,
        queues=queues,
        retries=retries,
        publisher=broker,
        receipts=receipts,
        clock=clock,
    )

    world = BrokerWorld(
        clock=clock,
        records=records,
        subscriptions=subscriptions,
        queues=queues,
        retries=retries,
        broker=broker,
        receipts=receipts,
        service=service,
    )
    if seed:
        world.scenario = seed_fanout_scenario(records, subscriptions, queues, clock)
    return world


def _offset(clock: Clock, seconds: float) -> datetime:
    base = clock.now()
    return base + timedelta(seconds=seconds)


def seed_fanout_scenario(
    records: InMemoryRecordStore,
    subscriptions: InMemorySubscriptionDirectory,
    queues: InMemoryQueueRegistry,
    clock: Clock,
) -> FanoutScenario:
    """播种题面示例：一次发布三条分支，两条同因失败，一条已送达。"""
    scenario = FanoutScenario()

    for branch, spec in BRANCHES.items():
        alias = spec["queue_alias"]
        queue_name = spec["queue"]
        queues.bind(alias, queue_name)
        scenario.aliases[branch] = alias
        scenario.queues[branch] = queue_name

        subscription = Subscription(
            subscription_id=spec["subscription_id"],
            queue_alias=alias,
            state=SubscriptionState.ACTIVE,
            display_name=spec["display_name"],
            updated_at=_offset(clock, 0),
        )
        subscriptions.add(subscription)
        scenario.subscriptions[branch] = subscription

        created_at = _offset(clock, 5 + len(branch))
        if branch == "risk":
            record = DeliveryRecord(
                record_id=spec["record_id"],
                publish_id=PUBLISH_ID,
                topic=TOPIC,
                subscription_id=spec["subscription_id"],
                queue_alias=alias,
                status=DeliveryStatus.DELIVERED,
                payload=dict(PAYLOAD),
                created_at=created_at,
                updated_at=_offset(clock, 6 + len(branch)),
            )
        else:
            record = DeliveryRecord(
                record_id=spec["record_id"],
                publish_id=PUBLISH_ID,
                topic=TOPIC,
                subscription_id=spec["subscription_id"],
                queue_alias=alias,
                status=DeliveryStatus.FAILED,
                payload=dict(PAYLOAD),
                failure=FailureInfo(
                    failure_id=spec["failure_id"],
                    cause=FAILURE_CAUSE_TIMEOUT,
                    message=f"{spec['display_name']}下游网关超时（3000ms）",
                    attempts=3,
                    occurred_at=created_at,
                ),
                created_at=created_at,
                updated_at=created_at,
            )
        records.add(record)
        scenario.records[branch] = record

    return scenario


def default_runtime_dir() -> Path:
    """模块内置运行数据目录（项目根/.runtime），所有数据都在本次工作区内。"""
    return Path(__file__).resolve().parents[1] / ".runtime"


def build_demo_world(*, json_receipts: bool = False, runtime_dir: str | Path | None = None) -> BrokerWorld:
    """CLI 演示用装配：可选把回执写入工作区内 JSON 文件。"""
    receipt_store: ReceiptRepository | None = None
    journal_path: Path | None = None
    if json_receipts:
        runtime = Path(runtime_dir) if runtime_dir is not None else default_runtime_dir() / "demo"
        runtime.mkdir(parents=True, exist_ok=True)
        receipt_store = JsonReceiptStore(runtime / "receipts.json")
        journal_path = runtime / "broker-journal.jsonl"
    return build_world(receipt_store=receipt_store, journal_path=journal_path)
