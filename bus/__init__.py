"""总线订阅投递层。

典型用法::

    from bus import Broker, PolicyStore, PolicyVersion, Subscription, Clause

    policies = PolicyStore()
    policies.register(PolicyVersion(
        version=1,
        subscriptions=(Subscription("alice", (
            Clause.of(("kind", "order")),
            Clause.of(("region", "eu")),
        )),),
        visible_fields={"alice": frozenset({"kind", "region", "payload.amount"})},
    ))
    broker = Broker(policies)
    broker.publish({"kind": "order", "region": "cn", "payload": {"amount": 5}})
    claim = broker.claim("alice")
    for delivery in claim.deliveries:
        ...  # delivery.view 已按领取时版本裁剪
        broker.ack(claim.token, delivery.record_id)
"""
from .broker import Broker, Claim, ClaimError, Delivery
from .clock import Clock, ManualClock, SystemClock
from .matching import build_view, is_visible, lookup, record_matches
from .policy import (
    Clause,
    FieldCondition,
    PolicyStore,
    PolicyVersion,
    Subscription,
)

__all__ = [
    "Broker",
    "Claim",
    "ClaimError",
    "Delivery",
    "Clock",
    "ManualClock",
    "SystemClock",
    "build_view",
    "is_visible",
    "lookup",
    "record_matches",
    "Clause",
    "FieldCondition",
    "PolicyStore",
    "PolicyVersion",
    "Subscription",
]
