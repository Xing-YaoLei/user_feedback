"""Shared deterministic scenario for the test suite.

This module is intentionally not named ``test_*.py`` so unittest discovery does
not collect it; test modules import :func:`build_scenario` from it.

The canonical chain used across tests::

    catalog-root
      └─ payments-team  G0  prefix "pay."                 [2026-01-01, 2026-12-31)
           ├─ reg-direct  "refund-service"  prefix "pay.refund."  (team 直登同名实例)
           └─ pay-oncall G1  prefix "pay.refund."        [2026-01-01, 2026-09-30)
                ├─ reg-oncall "refund-service" endpoint oncall-old
                └─ retry-squad G2 prefix "pay.refund.retry." [.., 2026-08-31)
                     └─ reg-worker "retry-worker"
"""

from __future__ import annotations

from dataclasses import dataclass

from service_catalog import (
    FakeClock,
    RecordingObserver,
    SequentialIdGenerator,
    ServiceCatalog,
)
from datetime import datetime, timezone

T0 = datetime(2026, 1, 1, 0, 0, 0, tzinfo=timezone.utc)
NOW = datetime(2026, 6, 1, 9, 0, 0, tzinfo=timezone.utc)
ROOT_END = datetime(2026, 12, 31, 23, 59, 59, tzinfo=timezone.utc)
MIDDLE_END = datetime(2026, 9, 30, 23, 59, 59, tzinfo=timezone.utc)
LEAF_END = datetime(2026, 8, 31, 23, 59, 59, tzinfo=timezone.utc)


@dataclass
class Scenario:
    catalog: ServiceCatalog
    clock: FakeClock
    observer: RecordingObserver
    root: object
    direct: object
    middle: object
    oncall: object
    leaf: object
    worker: object


def build_scenario(*, with_observer: bool = True) -> Scenario:
    clock = FakeClock(NOW)
    catalog = ServiceCatalog(clock=clock, id_generator=SequentialIdGenerator())
    observer = RecordingObserver() if with_observer else None
    if observer is not None:
        catalog.add_observer(observer)

    root = catalog.assign_prefix(
        "payments-team", "pay.", valid_from=T0, valid_until=ROOT_END
    )
    direct = catalog.register(
        root,
        "refund-service",
        "https://team-refund.example.internal:8080",
        prefix="pay.refund.",
        instance_id="reg-direct",
    )
    middle = catalog.delegate(
        root,
        "pay-oncall",
        "pay.refund.",
        valid_from=T0,
        valid_until=MIDDLE_END,
    )
    oncall = catalog.register(
        middle,
        "refund-service",
        "https://oncall-refund.example.internal:8443",
        instance_id="reg-oncall",
    )
    leaf = catalog.sub_delegate(
        middle,
        "retry-squad",
        "pay.refund.retry.",
        valid_from=T0,
        valid_until=LEAF_END,
    )
    worker = catalog.register(
        leaf,
        "retry-worker",
        "https://retry-worker.example.internal:9000",
        instance_id="reg-worker",
    )
    return Scenario(
        catalog=catalog,
        clock=clock,
        observer=observer,  # type: ignore[arg-type]
        root=root,
        direct=direct,
        middle=middle,
        oncall=oncall,
        leaf=leaf,
        worker=worker,
    )
