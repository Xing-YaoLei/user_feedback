"""Exception hierarchy for the service directory."""

from __future__ import annotations

from typing import Any


class DirectoryError(Exception):
    """Base class for all errors raised by this package."""


class UnknownAliasError(DirectoryError):
    """Raised when an alias is queried or edited but is not defined."""

    def __init__(self, alias: str) -> None:
        self.alias = alias
        super().__init__(f"unknown alias: {alias!r}")


class UnknownInstanceError(DirectoryError):
    """Raised when an instance is removed but is not defined."""

    def __init__(self, identity: str) -> None:
        self.identity = identity
        super().__init__(f"unknown instance: {identity!r}")


class ConfigurationError(DirectoryError):
    """Base class for errors that reject a configuration update."""


class UnknownReferenceError(ConfigurationError):
    """A reference points at an alias or instance that does not exist."""

    def __init__(self, alias: str, reference: Any) -> None:
        self.alias = alias
        self.reference = reference
        target = getattr(reference, "describe", None)
        description = target() if callable(target) else repr(reference)
        super().__init__(f"alias {alias!r} references unknown {description}")


class CycleError(ConfigurationError):
    """An update would introduce a cycle through alias references.

    ``chain`` is the closed alias chain that contains the cycle, for example
    ``("orders", "payments", "orders")``.  The first and last element are the
    same alias.
    """

    def __init__(self, chain: tuple[str, ...] | list[str]) -> None:
        self.chain = tuple(chain)
        super().__init__(
            "alias reference cycle detected: " + " -> ".join(self.chain)
        )

    def __reduce__(self) -> tuple[type[CycleError], tuple[tuple[str, ...]]]:
        return type(self), (self.chain,)
