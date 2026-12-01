"""Top-level convenience entry: ``import catalog``.

The canonical package is :mod:`service_catalog`; this thin alias module exists
so callers that prefer a short top-level module name can use either::

    from catalog import ServiceCatalog, FakeClock
    from service_catalog import ServiceCatalog, FakeClock
"""

from __future__ import annotations

from service_catalog import *  # noqa: F401,F403
from service_catalog import (  # noqa: F401
    ROOT_PRINCIPAL,
    CallableEndpoint,
    Catalog,
    CatalogError,
    Clock,
    Delegation,
    DelegationNotFound,
    DelegationRevoked,
    FakeClock,
    InstanceIdentity,
    Prefix,
    RecordingObserver,
    Registration,
    RemovalEvent,
    SequentialIdGenerator,
    ServiceCatalog,
    ServiceDirectory,
    ServiceRegistry,
    SystemClock,
    TimeWindow,
)

__all__ = [
    "ServiceCatalog",
    "Catalog",
    "ServiceRegistry",
    "ServiceDirectory",
    "FakeClock",
    "SystemClock",
    "Clock",
    "SequentialIdGenerator",
    "Prefix",
    "TimeWindow",
    "Delegation",
    "Registration",
    "InstanceIdentity",
    "RemovalEvent",
    "CallableEndpoint",
    "RecordingObserver",
    "CatalogError",
    "DelegationNotFound",
    "DelegationRevoked",
    "ROOT_PRINCIPAL",
]
