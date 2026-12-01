"""One sampling window: the unit that produces a delivery.

Design in one paragraph
-----------------------
Reports arrive in arbitrary batches.  Every distinct event is ranked by a key
that depends only on ``(seed, event_id)``.  Events of a category with a
reservation first fill that category's reserved seats, best rank first; a
reservation that cannot be filled because the category simply has too few
distinct events leaves its unused seats to the global competition.  All
remaining seats are then filled by the best-ranked events among *every* event
still waiting, regardless of category.  Because the decision only ever depends
on the set of distinct events and on the fixed ranking, sealing a window yields
the same delivery no matter how the reports were split into batches or in what
order they arrived.

Memory
------
Only events that currently hold a seat keep their payload.  Waiting events and
events that lost the competition keep just a rank key and an identity.  A
window therefore never buffers the body of the whole window: at most
``total_seats`` payloads are retained.
"""

from __future__ import annotations

from bisect import insort
from dataclasses import dataclass
from datetime import datetime
from typing import Iterable

from .clock import Clock, read
from .config import SubscriptionConfig
from .errors import (
    ConflictingReportError,
    UnknownCategoryError,
    WindowClosedError,
)
from .hashing import event_fingerprint, rank_key
from .model import Delivery, Event, ReportResult, Sample, Seat, WindowStats


@dataclass(slots=True)
class _Entry:
    """Per-event state.  Deliberately small: payloads live elsewhere."""

    event_id: str
    category: str
    identity: str
    fingerprint: str
    key: str
    reports: int = 1
    last_seen: datetime | None = None


@dataclass(slots=True)
class _Seat:
    entry: _Entry
    seat: Seat


class SamplingWindow:
    """Accumulates reports for one window and produces a deterministic delivery.

    Parameters
    ----------
    config:
        Total seat count, per-category reservations and the seed.
    window_id:
        Name of the window; reported back in the delivery.
    clock:
        Optional clock used only for timestamps.
    """

    def __init__(
        self,
        config: SubscriptionConfig | None = None,
        *,
        window_id: str = "window-1",
        clock: Clock | None = None,
    ) -> None:
        if config is None:
            config = SubscriptionConfig()
        if not isinstance(window_id, str) or not window_id:
            raise ValueError("window_id must be a non-empty string")
        self.config = config
        self.window_id = window_id
        self._clock = clock
        self._entries: dict[str, _Entry] = {}
        self._seats: dict[str, _Seat] = {}
        self._payloads: dict[str, object] = {}
        self._incoming: dict[str, object] = {}
        self._duplicates = 0
        self._sealed_at: datetime | None = None

        # Sorted views kept in step with ``_entries`` so that a rebalance
        # never has to re-sort the whole window.
        self._by_rank: list[_Entry] = []
        self._by_category: dict[str, list[_Entry]] = {
            category: [] for category in config.reserved
        }

    # -- reporting ---------------------------------------------------------

    def report(
        self, event: Event, *, observed_at: datetime | None = None
    ) -> ReportResult:
        """Record one report and return whether it provisionally holds a seat.

        ``observed_at`` lets a replay supply the original timestamp; it is used
        for bookkeeping only and never influences selection.
        """
        if self._sealed_at is not None:
            raise WindowClosedError(
                f"window {self.window_id!r} was sealed at {self._sealed_at.isoformat()}"
            )
        self._require_known_category(event.category)

        signature = event_fingerprint(event.event_id, event.category, event.identity)
        moment = observed_at if observed_at is not None else read(self._clock)
        entry = self._entries.get(event.event_id)
        duplicate = entry is not None

        if entry is None:
            entry = _Entry(
                event_id=event.event_id,
                category=event.category,
                identity=event.identity or event.event_id,
                fingerprint=signature,
                key=rank_key(self.config.seed, event.event_id),
                last_seen=moment,
            )
            self._entries[event.event_id] = entry
            self._index(entry)
        elif entry.fingerprint != signature:
            raise ConflictingReportError(
                f"event {event.event_id!r} was first reported as "
                f"({entry.category!r}, {entry.identity!r}) and cannot be re-reported "
                f"as ({event.category!r}, {event.identity!r})"
            )
        else:
            entry.reports += 1
            entry.last_seen = moment
            self._duplicates += 1

        if event.payload is not None:
            self._incoming[event.event_id] = event.payload

        self._rebalance()

        held = self._seats.get(event.event_id)
        return ReportResult(
            event_id=entry.event_id,
            category=entry.category,
            duplicate=duplicate,
            selected=held is not None,
            seat=held.seat if held is not None else None,
            received_at=moment,
        )

    def report_many(
        self, events: Iterable[Event], *, observed_at: datetime | None = None
    ) -> list[ReportResult]:
        """Report a batch of events in order; see :meth:`report`."""
        return [self.report(event, observed_at=observed_at) for event in events]

    # -- selection ---------------------------------------------------------

    def _require_known_category(self, category: str) -> None:
        if self.config.strict_categories and category not in self.config.reserved:
            raise UnknownCategoryError(
                f"category {category!r} has no configuration and the subscription "
                f"is strict; configure every category that may appear"
            )

    @staticmethod
    def _order(entry: _Entry) -> tuple[str, str]:
        """Rank key first, event id as a deterministic tie-breaker."""
        return (entry.key, entry.event_id)

    def _index(self, entry: _Entry) -> None:
        """Insert a new entry into both sorted views (``insort`` = O(n) moves)."""
        insort(self._by_rank, entry, key=self._order)
        ranked = self._by_category.get(entry.category)
        if ranked is not None:
            insort(ranked, entry, key=self._order)

    def _choose(self) -> dict[str, Seat]:
        """Assign every available seat.  Pure function of the event set.

        Selection walks the two sorted views in order:

        * each reserved category considers only its own events;
        * the global competition walks *all* events and skips the ones already
          seated.

        Walking, instead of sorting the event set again, costs
        ``O((seats + #categories) * log n)`` per call while producing exactly
        the same result as a full sort -- the winner of the i-th pass is the
        i-th best-ranked candidate under the same total order.
        """
        chosen: dict[str, Seat] = {}

        # 1. Reserved seats: the best-ranked events of each reserved category.
        for category, budget in self.config.reserved_sorted:
            if budget <= 0:
                continue
            ranked = self._by_category.get(category)
            if not ranked:
                continue
            for entry in ranked[:budget]:
                chosen[entry.event_id] = Seat.RESERVED
            # Anything the category cannot occupy stays free for step 2.

        # 2. Every seat still free -- unused reservations included -- goes to
        #    the best remaining events overall, whatever their category.
        free = self.config.total_seats - len(chosen)
        if free > 0:
            for entry in self._by_rank:
                if entry.event_id in chosen:
                    continue
                chosen[entry.event_id] = Seat.COMPETITIVE
                free -= 1
                if free == 0:
                    break

        return chosen

    def _rebalance(self) -> None:
        """Recompute the seat assignment from scratch.

        Recomputing, rather than patching incrementally, is what makes the
        outcome independent of arrival order: the assignment is a pure
        function of the distinct event set, never of the history that built it.
        """
        chosen = self._choose()

        pool = {**self._payloads, **self._incoming}
        self._incoming.clear()
        self._payloads = {
            event_id: pool[event_id]
            for event_id in chosen
            if event_id in pool
        }
        self._seats = {
            event_id: _Seat(entry=self._entries[event_id], seat=seat)
            for event_id, seat in chosen.items()
        }

    # -- sealing -----------------------------------------------------------

    @property
    def sealed(self) -> bool:
        return self._sealed_at is not None

    @property
    def sealed_at(self) -> datetime | None:
        return self._sealed_at

    def seal(self, *, sealed_at: datetime | None = None) -> Delivery:
        """Seal the window and return the final delivery.

        Sealing is idempotent: calling it twice returns an equal delivery.
        Only sealing materializes the ordered sample list, so a subscriber
        never needs the whole window body before that point.
        """
        if self._sealed_at is None:
            self._rebalance()
            self._sealed_at = (
                sealed_at if sealed_at is not None else read(self._clock)
            )

        ordered = sorted(self._seats.values(), key=lambda seat: self._order(seat.entry))
        samples = tuple(
            Sample(
                event_id=seat.entry.event_id,
                category=seat.entry.category,
                identity=seat.entry.identity,
                rank_key=seat.entry.key,
                seat=seat.seat,
                payload=self._payloads.get(seat.entry.event_id),
            )
            for seat in ordered
        )
        return Delivery(
            window_id=self.window_id,
            samples=samples,
            sealed_at=self._sealed_at,
            total_seats=self.config.total_seats,
        )

    # -- introspection -----------------------------------------------------

    def stats(self) -> WindowStats:
        counts = {Seat.RESERVED: 0, Seat.COMPETITIVE: 0}
        for seat in self._seats.values():
            counts[seat.seat] += 1
        return WindowStats(
            window_id=self.window_id,
            distinct_events=len(self._entries),
            duplicate_reports=self._duplicates,
            selected_samples=len(self._seats),
            retained_payloads=len(self._payloads),
            reserved_seats=counts[Seat.RESERVED],
            competitive_seats=counts[Seat.COMPETITIVE],
            free_seats=self.config.total_seats - len(self._seats),
            sealed=self.sealed,
        )

    def snapshot_ids(self) -> tuple[str, ...]:
        """Current provisional selection, in delivery order."""
        ordered = sorted(self._seats.values(), key=lambda seat: self._order(seat.entry))
        return tuple(seat.entry.event_id for seat in ordered)

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return (
            f"SamplingWindow(window_id={self.window_id!r}, "
            f"total_seats={self.config.total_seats}, "
            f"distinct={len(self._entries)}, selected={len(self._seats)}, "
            f"sealed={self.sealed})"
        )
