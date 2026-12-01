"""service_discovery — version-aware parsing and negative-result caching for
sharded service discovery.

Public entry points
------------------
* :class:`KeyRange` / :func:`merge_ranges` — query scope and shard ranges.
* :class:`ShardDirectory` / :func:`parse_directory` — directory versions and
  shard assignment planning.
* :func:`parse_response` / :func:`parse_instance` — strict wire parsing.
* :class:`NegativeResultCache` / :class:`EmptyCertificate` — TTL negative cache
  with evidence-correspondence reuse.
* :class:`DiscoveryClient` / :func:`discover` — fan-out aggregation with
  unknown-range tracking and cache updates.
* Adapters: :class:`ScriptedTransport`, :class:`ScriptedCall`,
  :class:`InMemoryShardTransport`.
* Clocks: :class:`FakeClock`, :class:`SystemClock`.

Quick start::

    from service_discovery import (
        DiscoveryClient, FakeClock, ScriptedTransport, ScriptedCall,
        parse_directory, KeyRange,
    )

    directory = parse_directory({
        "version": 1,
        "shards": {"a": [[0, 100]], "b": [[100, 200]]},
    })
    transport = ScriptedTransport({
        "a": [ScriptedCall.empty("a", 1)],
        "b": [ScriptedCall.empty("b", 1)],
    })
    client = DiscoveryClient(transport, clock=FakeClock(0.0), cache_ttl=30)
    result = client.query(KeyRange(0, 200), directory)
    assert result.confirmed_empty
"""

from __future__ import annotations

from .aggregator import DiscoveryClient, QueryResult, discover
from .cache import (
    CachedFragment,
    CacheStats,
    EmptyCertificate,
    NegativeResultCache,
    PieceEvidence,
)
from .clock import Clock, FakeClock, SystemClock
from .directory import CoveragePiece, QueryPlan, ShardDirectory, build_plan, parse_directory
from .errors import (
    DiscoveryError,
    ParseError,
    ShardError,
    ShardProtocolError,
    ShardTimeout,
    ShardUnavailable,
)
from .model import (
    CacheHitInfo,
    DiscardedEvidence,
    Instance,
    InstanceObservation,
    LateResponse,
    QueryStatus,
    ResponseKind,
    ShardResponse,
    UnknownRange,
    UnknownReason,
)
from .parsing import parse_instance, parse_response, parse_responses
from .ranges import KeyRange, as_range, merge_ranges, subtract_many
from .transport import (
    CallFailure,
    CallResponse,
    InMemoryShardTransport,
    ScriptedCall,
    ScriptedTransport,
    ShardCall,
    ShardTransport,
)

__version__ = "1.0.0"

__all__ = [
    # ranges
    "KeyRange",
    "as_range",
    "merge_ranges",
    "subtract_many",
    # clock
    "Clock",
    "FakeClock",
    "SystemClock",
    # errors
    "DiscoveryError",
    "ParseError",
    "ShardError",
    "ShardTimeout",
    "ShardUnavailable",
    "ShardProtocolError",
    # model
    "Instance",
    "ShardResponse",
    "ResponseKind",
    "UnknownReason",
    "QueryStatus",
    "InstanceObservation",
    "UnknownRange",
    "CacheHitInfo",
    "LateResponse",
    "DiscardedEvidence",
    # parsing
    "parse_response",
    "parse_responses",
    "parse_instance",
    # directory
    "ShardDirectory",
    "CoveragePiece",
    "QueryPlan",
    "build_plan",
    "parse_directory",
    # cache
    "NegativeResultCache",
    "EmptyCertificate",
    "PieceEvidence",
    "CachedFragment",
    "CacheStats",
    # transport
    "ShardTransport",
    "ShardCall",
    "CallResponse",
    "CallFailure",
    "ScriptedTransport",
    "ScriptedCall",
    "InMemoryShardTransport",
    # aggregator / entry points
    "DiscoveryClient",
    "QueryResult",
    "discover",
    "__version__",
]
