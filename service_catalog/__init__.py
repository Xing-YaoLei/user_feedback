"""service_catalog — delegated service catalog with scoped authorization chains.

The package implements the CODE-231 rule: *delegated registration can only take
effect inside the approved service scope*.

Quick start::

    from service_catalog import ServiceCatalog, FakeClock, SequentialIdGenerator

    catalog = ServiceCatalog(clock=FakeClock("2026-06-01T09:00:00Z"),
                             id_generator=SequentialIdGenerator())
    team = catalog.assign_prefix("payments-team", "pay.",
                                 valid_until="2026-12-31T23:59:59Z")
    oncall = catalog.delegate(team, "pay-oncall", "pay.refund.",
                               valid_until="2026-09-30T23:59:59Z")
    catalog.register(oncall, "refund-service", "https://refund.example:8443")
    print(catalog.discover(service_name="refund-service"))

See ``python3 -m service_catalog`` for a runnable end-to-end scenario and
``README.md`` for the full contract.
"""

from __future__ import annotations

from .catalog import ROOT_PRINCIPAL, ServiceCatalog
from .clock import Clock, FakeClock, SystemClock, as_datetime
from .errors import (
    CatalogError,
    DelegationExpired,
    DelegationError,
    DelegationNotFound,
    DelegationRevoked,
    DuplicateRegistration,
    InvalidInterval,
    PrefixOutOfScope,
    RegistrationError,
    RegistrationNotFound,
    ScopeViolation,
    ValidityOutOfScope,
)
from .ids import IdGenerator, SequentialIdGenerator, UuidIdGenerator
from .model import (
    CallableEndpoint,
    Delegation,
    GrantStatus,
    InstanceIdentity,
    Registration,
    RegistrationStatus,
    RemovalEvent,
    RemovalReason,
    RemovedInstance,
)
from .observer import CallableObserver, ObserverHub, RecordingObserver, RemovalObserver
from .repository import CatalogRepository, InMemoryRepository
from .scope import Prefix, TimeWindow, intersect_windows

__version__ = "1.0.0"

#: A handful of domain aliases so callers can pick the vocabulary they prefer.
Catalog = ServiceCatalog
ServiceRegistry = ServiceCatalog
ServiceDirectory = ServiceCatalog
Directory = ServiceCatalog
Endpoint = CallableEndpoint

__all__ = [
    # version / constants
    "__version__",
    "ROOT_PRINCIPAL",
    # main facade + aliases
    "ServiceCatalog",
    "Catalog",
    "ServiceRegistry",
    "ServiceDirectory",
    "Directory",
    # clock / ids / storage adapters
    "Clock",
    "SystemClock",
    "FakeClock",
    "as_datetime",
    "IdGenerator",
    "UuidIdGenerator",
    "SequentialIdGenerator",
    "CatalogRepository",
    "InMemoryRepository",
    # scope value objects
    "Prefix",
    "TimeWindow",
    "intersect_windows",
    # domain model
    "Delegation",
    "Registration",
    "InstanceIdentity",
    "RemovedInstance",
    "RemovalEvent",
    "CallableEndpoint",
    "Endpoint",
    "GrantStatus",
    "RegistrationStatus",
    "RemovalReason",
    # observers
    "RemovalObserver",
    "CallableObserver",
    "RecordingObserver",
    "ObserverHub",
    # errors
    "CatalogError",
    "DelegationError",
    "DelegationNotFound",
    "DelegationRevoked",
    "DelegationExpired",
    "ScopeViolation",
    "PrefixOutOfScope",
    "ValidityOutOfScope",
    "InvalidInterval",
    "RegistrationError",
    "RegistrationNotFound",
    "DuplicateRegistration",
]
