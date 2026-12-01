"""Shared helpers for the service directory tests.

Nothing here touches the network or the real clock; every fixture is built
from plain in-memory data so the suite is repeatable.
"""

from __future__ import annotations

import unittest

from service_directory import (
    AliasRef,
    Instance,
    InstanceRef,
    ServiceDirectory,
)


def i(name: str, **payload) -> InstanceRef:
    return InstanceRef(name)


def a(name: str) -> AliasRef:
    return AliasRef(name)


def inst(name: str, **payload) -> Instance:
    return Instance(name, payload)


def ids(members) -> list[str]:
    return list(members.identities)


class Recorder:
    """A subscriber that records every event it is handed."""

    def __init__(self) -> None:
        self.events = []

    def __call__(self, event) -> None:
        self.events.append(event)

    @property
    def additions(self) -> list[str]:
        return [identity for event in self.events for identity in event.added.identities]

    @property
    def removals(self) -> list[str]:
        return [identity for event in self.events for identity in event.removed.identities]


class DirectoryTestCase(unittest.TestCase):
    """Base class providing a small, predictable graph."""

    def setUp(self) -> None:
        self.directory = ServiceDirectory(
            {
                "orders": [a("payments"), i("orders-api-1")],
                "payments": [i("payments-api-1"), a("ledger")],
                "ledger": [i("ledger-1")],
                "frontend": [a("orders"), a("payments")],
            }
        )
        self.recorder = Recorder()
        self.directory.watch("frontend", self.recorder)

    def assert_members(self, alias: str, expected: list[str]) -> None:
        self.assertEqual(ids(self.directory.resolve(alias)), expected)
