"""Shared fixtures and helpers for the sampling tests."""

from __future__ import annotations

import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:  # allow running from the tests directory
    sys.path.insert(0, str(PROJECT_ROOT))

from bus_sampling import (  # noqa: E402
    Event,
    ManualClock,
    SamplingSubscription,
    SamplingWindow,
    SubscriptionConfig,
)

T0 = datetime(2026, 12, 2, 9, 0, tzinfo=timezone.utc)


def event(event_id: str, category: str, identity: str | None = None, payload=None) -> Event:
    return Event(
        event_id=event_id,
        category=category,
        identity=identity,
        payload=payload,
    )


def make_window(
    *,
    total_seats: int = 20,
    reserved: dict[str, int] | None = None,
    seed: str | int = "test-seed",
    window_id: str = "w0",
    clock=None,
) -> SamplingWindow:
    return SamplingWindow(
        SubscriptionConfig(
            total_seats=total_seats,
            reserved=reserved or {},
            seed=seed,
        ),
        window_id=window_id,
        clock=clock,
    )


def make_subscription(**kwargs) -> SamplingSubscription:
    kwargs.setdefault("clock", ManualClock(T0))
    return SamplingSubscription(**kwargs)


class WorkspaceTestCase(unittest.TestCase):
    """Base class that keeps any scratch files inside the workspace tests dir."""

    def setUp(self) -> None:
        import tempfile

        self._tmp = tempfile.TemporaryDirectory(dir=PROJECT_ROOT / "tests")
        self.tmp_path = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()
