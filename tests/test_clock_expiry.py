"""Tests for controllable-clock validity filtering and expiry sweeping."""

from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone

from service_catalog import DelegationExpired, FakeClock, RecordingObserver, ServiceCatalog

UTC = timezone.utc
JAN_1 = datetime(2026, 1, 1, tzinfo=UTC)
MAR_1 = datetime(2026, 3, 1, 0, 0, 0, tzinfo=UTC)
DEC_31 = datetime(2026, 12, 31, 23, 59, 59, tzinfo=UTC)


class ClockExpiryTests(unittest.TestCase):
    def test_discovery_time_filters_without_mutating_records(self) -> None:
        clock = FakeClock(datetime(2026, 1, 15, tzinfo=UTC))
        cat = ServiceCatalog(clock=clock)
        root = cat.assign_prefix("team", "svc.", valid_from=JAN_1, valid_until=DEC_31)
        reg = cat.register(
            root,
            "svc",
            "https://svc.example",
            valid_from=JAN_1,
            valid_until=MAR_1,
            instance_id="reg-time",
        )

        self.assertEqual([ep.instance_id for ep in cat.discover()], ["reg-time"])

        # At the exact exclusive end instant the instance is no longer live.
        self.assertEqual(cat.discover(now=MAR_1), [])
        # Just before the end it is still live.
        self.assertEqual(
            [ep.instance_id for ep in cat.discover(now=MAR_1 - timedelta(seconds=1))],
            ["reg-time"],
        )
        # Historical queries keep working and the record stays ACTIVE until sweep.
        clock.set(datetime(2026, 6, 1, tzinfo=UTC))
        self.assertEqual(cat.discover(), [])
        historical = cat.discover(now=datetime(2026, 2, 1, tzinfo=UTC))
        self.assertEqual(len(historical), 1)
        self.assertEqual(reg.status.value, "active")

    def test_sweep_expired_emits_identity_event(self) -> None:
        clock = FakeClock(datetime(2026, 1, 15, tzinfo=UTC))
        observer = RecordingObserver()
        cat = ServiceCatalog(clock=clock, observers=[observer])
        root = cat.assign_prefix("team", "svc.", valid_from=JAN_1, valid_until=DEC_31)
        cat.register(
            root, "svc", "https://svc.example", valid_from=JAN_1, valid_until=MAR_1,
            instance_id="reg-exp",
        )

        clock.set(MAR_1 + timedelta(days=1))
        event = cat.sweep_expired()
        self.assertEqual([i.instance_id for i in event.identities], ["reg-exp"])
        self.assertEqual(event.reason, "expired")
        self.assertEqual(len(observer.events), 1)
        self.assertEqual(observer.events[0].reason, "expired")
        self.assertEqual(cat.get_registration("reg-exp").status.value, "removed")

        # Sweeping again removes nothing and does not re-notify.
        again = cat.sweep_expired()
        self.assertEqual(len(again), 0)
        self.assertEqual(len(observer.events), 1)

    def test_chain_layer_expiry_invalidates_registration(self) -> None:
        # The registration itself is open-ended, but its middle delegation
        # expires on 2026-02-01; the effective chain intersection wins.
        clock = FakeClock(datetime(2026, 1, 15, tzinfo=UTC))
        observer = RecordingObserver()
        cat = ServiceCatalog(clock=clock, observers=[observer])
        root = cat.assign_prefix("team", "pay.", valid_from=JAN_1, valid_until=DEC_31)
        middle_end = datetime(2026, 2, 1, tzinfo=UTC)
        middle = cat.delegate(
            root, "oncall", "pay.refund.", valid_from=JAN_1, valid_until=middle_end
        )
        cat.register(middle, "refund", "https://refund.example", instance_id="reg-chain-exp")

        self.assertEqual(
            [ep.instance_id for ep in cat.discover()], ["reg-chain-exp"]
        )
        clock.set(datetime(2026, 2, 2, tzinfo=UTC))
        self.assertEqual(cat.discover(), [])

        event = cat.sweep_expired()
        self.assertEqual(
            [i.instance_id for i in event.identities], ["reg-chain-exp"]
        )
        self.assertEqual(cat.get_delegation(middle.id).status.value, "expired")
        self.assertEqual(len(observer.events), 1)

        # A swept-expired chain node can no longer host new registrations.
        with self.assertRaises(DelegationExpired):
            cat.register(middle, "new-svc", "https://new.example")

    def test_fake_clock_advance_helper(self) -> None:
        clock = FakeClock("2026-01-01T00:00:00Z")
        clock.advance(days=10, hours=2)
        self.assertEqual(clock.now(), datetime(2026, 1, 11, 2, 0, 0, tzinfo=UTC))
        clock.advance(timedelta(minutes=30))
        self.assertEqual(clock.now(), datetime(2026, 1, 11, 2, 30, 0, tzinfo=UTC))
        clock.advance(delta=timedelta(seconds=15))
        self.assertEqual(clock.now(), datetime(2026, 1, 11, 2, 30, 15, tzinfo=UTC))
        self.assertEqual(clock(), clock.now())


if __name__ == "__main__":
    unittest.main(verbosity=2)
