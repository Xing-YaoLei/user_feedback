"""Reachability adapters.

Only service versions with at least one *reachable* endpoint can be selected.
The probe is an injected port so tests stay deterministic with static or
scripted adapters while production code can plug in real health checks.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable, FrozenSet, Protocol, runtime_checkable

from .catalog import Endpoint, ServiceVersion
from .versions import Version


@runtime_checkable
class ReachabilityProbe(Protocol):
    """Decides which endpoints of a service version are reachable."""

    def reachable_endpoints(
        self, service: str, version: Version, endpoints: tuple[Endpoint, ...]
    ) -> tuple[Endpoint, ...]:
        """Return the subset of *endpoints* that can currently be called."""


class StaticReachability:
    """Probe whose decision is fixed up front (or always reachable).

    ``unreachable`` is a set of ``(service, version-string)`` pairs or
    ``service`` names (whole service).  Everything else is reachable.
    """

    def __init__(
        self,
        unreachable: FrozenSet[tuple[str, str]] | FrozenSet[str] = frozenset(),
    ) -> None:
        self._unreachable = frozenset(unreachable)

    @classmethod
    def all_reachable(cls) -> "StaticReachability":
        return cls(frozenset())

    def reachable_endpoints(
        self, service: str, version: Version, endpoints: tuple[Endpoint, ...]
    ) -> tuple[Endpoint, ...]:
        key_pair = (service, str(version))
        if service in self._unreachable or key_pair in self._unreachable:
            return ()
        return tuple(endpoints)


@dataclass
class ScriptedReachability:
    """Probe driven by a user-supplied callable, e.g. to simulate flapping.

    The callable receives ``(service, version, endpoints)`` and returns the
    reachable subset (an empty tuple means "no reachable endpoint").
    """

    func: Callable[[str, Version, tuple[Endpoint, ...]], tuple[Endpoint, ...]]
    calls: list[tuple[str, str]] = field(default_factory=list)

    def reachable_endpoints(
        self, service: str, version: Version, endpoints: tuple[Endpoint, ...]
    ) -> tuple[Endpoint, ...]:
        self.calls.append((service, str(version)))
        return self.func(service, version, endpoints)


def has_reachable_endpoint(service_version: ServiceVersion, probe: ReachabilityProbe) -> bool:
    """Return True if the probe confirms at least one reachable endpoint."""
    return bool(probe.reachable_endpoints(service_version.service, service_version.version, service_version.endpoints))
