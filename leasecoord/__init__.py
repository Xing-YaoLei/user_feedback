"""leasecoord — generation leases with cache-backed reads and safe publishing.

Public entry points
-------------------
>>> from leasecoord import (
...     Coordinator, ReadNode, InMemoryTransport, VirtualClock,
...     run_two_round_scenario,
... )

The package is standard-library only and fully deterministic.  Run the bundled
two-round story with::

    python3 -B -m leasecoord
    python3 -B -m leasecoord --json
"""

from __future__ import annotations

from .clock import Clock, VirtualClock
from .coordinator import (
    Coordinator,
    Publication,
    UnknownGenerationError,
)
from .model import (
    AckOutcome,
    AckResult,
    Event,
    Lease,
    LeaseGrant,
    LeaseState,
    LeaseWait,
    LeaseNotReadyError,
    PublicationInProgressError,
    PublicationState,
    ReadOutcome,
    RevocationNotice,
)
from .reader import CACHE_MISS, CachedEntry, ReadNode
from .scenario import ScenarioReport, run_two_round_scenario, render_timeline
from .transport import COORDINATOR, Envelope, InMemoryTransport

__version__ = "1.0.0"

__all__ = [
    # clock
    "Clock",
    "VirtualClock",
    # coordinator
    "Coordinator",
    "Publication",
    "UnknownGenerationError",
    # reader
    "ReadNode",
    "CachedEntry",
    "CACHE_MISS",
    # transport
    "InMemoryTransport",
    "Envelope",
    "COORDINATOR",
    # model
    "Lease",
    "LeaseGrant",
    "LeaseWait",
    "LeaseState",
    "LeaseNotReadyError",
    "PublicationState",
    "PublicationInProgressError",
    "RevocationNotice",
    "AckResult",
    "AckOutcome",
    "Event",
    "ReadOutcome",
    # scenario
    "run_two_round_scenario",
    "render_timeline",
    "ScenarioReport",
    "__version__",
]
