"""Subscription configuration, validated when the subscription is created.

The quota rule is enforced here and nowhere else: the sum of all per-category
reservations may not exceed the total number of seats, otherwise the ``N``
deliveries per window could not be honoured.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Mapping

from .errors import QuotaError

DEFAULT_TOTAL_SEATS = 20
"""Twenty samples per window, i.e. the "at most 20 per minute" target."""


def _validate_seats(name: str, value: object) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise QuotaError(f"{name} must be an int, got {value!r}")
    if value < 0:
        raise QuotaError(f"{name} must be >= 0, got {value}")
    return value


@dataclass(frozen=True, slots=True)
class SubscriptionConfig:
    """Everything the sampler needs to know before the first event arrives.

    ``reserved`` maps a category to the number of seats it keeps regardless of
    how rarely it appears.  A category that is not listed simply has no
    reservation and can only earn seats in the global competition.
    """

    total_seats: int = DEFAULT_TOTAL_SEATS
    reserved: Mapping[str, int] = field(default_factory=dict)
    seed: str | int = "default"
    # When true, a category missing from ``reserved`` is rejected at report
    # time instead of silently competing for the leftover seats.  Off by
    # default so a new category appearing mid-stream cannot break ingestion;
    # turn it on when ``reserved`` is meant to be exhaustive.
    strict_categories: bool = False

    def __post_init__(self) -> None:
        _validate_seats("total_seats", self.total_seats)
        if self.total_seats < 1:
            raise QuotaError("total_seats must be at least 1")

        normalized: dict[str, int] = {}
        for category, seats in dict(self.reserved).items():
            if not isinstance(category, str) or not category:
                raise QuotaError(
                    f"reserved category names must be non-empty strings, got {category!r}"
                )
            if category in normalized:
                raise QuotaError(f"duplicate reservation for category {category!r}")
            normalized[category] = _validate_seats(
                f"reserved[{category!r}]", seats
            )

        reserved_total = sum(normalized.values())
        if reserved_total > self.total_seats:
            raise QuotaError(
                f"reserved seats ({reserved_total}) exceed total_seats "
                f"({self.total_seats})"
            )

        if isinstance(self.seed, bool) or not isinstance(self.seed, (str, int)):
            raise QuotaError(f"seed must be a str or int, got {self.seed!r}")
        if not isinstance(self.strict_categories, bool):
            raise QuotaError(
                f"strict_categories must be a bool, got {self.strict_categories!r}"
            )

        object.__setattr__(self, "reserved", MappingProxyType(normalized))

    @property
    def reserved_total(self) -> int:
        """Upper bound on the seats that can be claimed by reservations."""
        return sum(self.reserved.values())

    @property
    def competitive_budget(self) -> int:
        """Seats that remain for the global competition when every reservation
        is fully used.  Actual leftover seats can be larger."""
        return self.total_seats - self.reserved_total

    def reservation_for(self, category: str) -> int:
        return self.reserved.get(category, 0)

    @property
    def reserved_sorted(self) -> tuple[tuple[str, int], ...]:
        """``(category, seats)`` pairs in a fixed order.

        Selection iterates this, not the caller's mapping, so an unordered
        dict can never leak arrival-order dependence into the result.
        """
        return tuple(sorted(self.reserved.items()))
