"""Runnable end-to-end example: ``python3 -B -m bus_sampling``.

Builds a consumer-facing subscription, replays the same window in two
different batch orders, and prints the (identical) delivery for each.
"""

from __future__ import annotations

from random import Random

from .clock import ManualClock
from .model import Event, Seat
from .subscriber import CollectingSubscriber
from .subscription import InMemoryBus, SamplingSubscription

CATEGORIES = ("alarm", "security", "disk", "network")
RESERVED = {"alarm": 3, "security": 2}
TOTAL_SEATS = 8
SEED = "pro218"


def build_events(count: int = 40, seed: int = 7) -> list[Event]:
    """A reproducible mix where rare categories are a small share."""
    rng = Random(seed)
    weights = (2, 3, 15, 20)  # alarm and security are deliberately rare
    events: list[Event] = []
    for index in range(count):
        category = rng.choices(CATEGORIES, weights=weights, k=1)[0]
        event_id = f"{category}-{index:03d}"
        events.append(
            Event(
                event_id=event_id,
                category=category,
                identity=f"source-{index % 4}",
                payload={"message": f"payload for {event_id}"},
            )
        )
    return events


def run(events: list[Event], batches: int, *, reverse: bool) -> tuple[CollectingSubscriber, SamplingSubscription]:
    clock = ManualClock()
    subscription = SamplingSubscription(
        total_seats=TOTAL_SEATS,
        reserved=RESERVED,
        seed=SEED,
        clock=clock,
    )
    subscriber = CollectingSubscriber()
    subscription.on_window("minute-0", subscriber)
    bus = InMemoryBus(subscription)

    ordered = list(reversed(events)) if reverse else list(events)
    size = max(1, len(ordered) // batches)
    for index, event in enumerate(ordered):
        bus.send("minute-0", event)  # one event per send
        if index % size == size - 1:  # flush irregularly to vary batch splits
            bus.flush("minute-0")
        clock.advance(seconds=1)
    bus.seal("minute-0")
    return subscriber, subscription


def main() -> int:
    events = build_events()
    subscriber_a, sub_a = run(events, batches=4, reverse=False)
    subscriber_b, sub_b = run(events, batches=4, reverse=True)

    delivery_a = subscriber_a.deliveries[0]
    delivery_b = subscriber_b.deliveries[0]

    print(f"distinct events reported: {sub_a.stats('minute-0').distinct_events}")
    print(f"delivered samples:        {len(delivery_a.samples)} / {TOTAL_SEATS} seats")
    print(
        f"reserved={delivery_a.reserved_count} "
        f"competitive={delivery_a.competitive_count}"
    )
    print()
    for sample in delivery_a.samples:
        print(
            f"  {sample.seat.value:11s} {sample.category:8s} "
            f"{sample.event_id:16s} {sample.rank_key}"
        )
    print()
    same = delivery_a.event_ids == delivery_b.event_ids
    print(f"batch order A: {delivery_a.event_ids}")
    print(f"batch order B: {delivery_b.event_ids}")
    print(f"deliveries identical: {same}")
    print(f"retained payloads at seal: {sub_a.stats('minute-0').retained_payloads}")

    reserved_categories = {
        sample.category for sample in delivery_a.samples if sample.seat is Seat.RESERVED
    }
    print(f"categories holding reserved seats: {sorted(reserved_categories)}")
    return 0 if same else 1


if __name__ == "__main__":
    raise SystemExit(main())
