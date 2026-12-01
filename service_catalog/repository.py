"""Storage adapter seam plus an in-memory implementation.

The catalog only depends on the :class:`CatalogRepository` protocol, so the
in-memory store can be replaced by a JSON/SQL adapter without touching chain
logic.  All data for tests and demos lives inside the workspace process; no
files are written by the default implementation.
"""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from .model import Delegation, Registration


@runtime_checkable
class CatalogRepository(Protocol):
    def add_delegation(self, delegation: Delegation) -> None: ...

    def update_delegation(self, delegation: Delegation) -> None: ...

    def get_delegation(self, delegation_id: str) -> Delegation | None: ...

    def list_delegations(self) -> list[Delegation]: ...

    def add_registration(self, registration: Registration) -> None: ...

    def update_registration(self, registration: Registration) -> None: ...

    def get_registration(self, registration_id: str) -> Registration | None: ...

    def list_registrations(self) -> list[Registration]: ...


class InMemoryRepository:
    """Dict-backed repository with insertion-ordered listing."""

    def __init__(self) -> None:
        self._delegations: dict[str, Delegation] = {}
        self._registrations: dict[str, Registration] = {}

    # -- delegations -------------------------------------------------------
    def add_delegation(self, delegation: Delegation) -> None:
        if delegation.id in self._delegations:
            raise ValueError(f"delegation id already exists: {delegation.id}")
        self._delegations[delegation.id] = delegation

    def update_delegation(self, delegation: Delegation) -> None:
        self._delegations[delegation.id] = delegation

    def get_delegation(self, delegation_id: str) -> Delegation | None:
        return self._delegations.get(delegation_id)

    def list_delegations(self) -> list[Delegation]:
        return list(self._delegations.values())

    # -- registrations -----------------------------------------------------
    def add_registration(self, registration: Registration) -> None:
        if registration.id in self._registrations:
            raise ValueError(f"registration id already exists: {registration.id}")
        self._registrations[registration.id] = registration

    def update_registration(self, registration: Registration) -> None:
        self._registrations[registration.id] = registration

    def get_registration(self, registration_id: str) -> Registration | None:
        return self._registrations.get(registration_id)

    def list_registrations(self) -> list[Registration]:
        return list(self._registrations.values())

    # -- diagnostics -------------------------------------------------------
    def clear(self) -> None:
        self._delegations.clear()
        self._registrations.clear()
