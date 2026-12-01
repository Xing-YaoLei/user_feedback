"""Subscription and bus-adapter wiring, including the subscriber hand-off."""

from __future__ import annotations

import json
import unittest

from support import T0, WorkspaceTestCase, event, make_subscription

from bus_sampling import (
    CollectingSubscriber,
    Delivery,
    InMemoryBus,
    JsonLinesSink,
    Sample,
    SamplingError,
    Seat,
    UnknownWindowError,
    WindowClosedError,
)


class SubscriptionTests(unittest.TestCase):
    def test_subscriber_is_called_once_at_seal(self):
        subscription = make_subscription(total_seats=3, reserved={"alarm": 1})
        subscriber = CollectingSubscriber()
        subscription.set_consumer(subscriber)

        subscription.report("m", event("a", "alarm"))
        subscription.report("m", event("b", "noise"))
        self.assertEqual(subscriber.deliveries, [])  # nothing before the seal

        delivery = subscription.seal_window("m")
        self.assertEqual(len(subscriber.deliveries), 1)
        self.assertEqual(subscriber.deliveries[0], delivery)
        self.assertEqual(set(subscriber.consumed_ids), {"a", "b"})

    def test_sealing_twice_does_not_redeliver(self):
        subscription = make_subscription(total_seats=2)
        subscriber = CollectingSubscriber()
        subscription.set_consumer(subscriber)
        subscription.report("m", event("a", "alarm"))
        subscription.seal_window("m")
        subscription.seal_window("m")
        self.assertEqual(len(subscriber.deliveries), 1)

    def test_per_window_consumer_overrides_the_default(self):
        subscription = make_subscription(total_seats=2)
        default, specific = CollectingSubscriber(), CollectingSubscriber()
        subscription.set_consumer(default)
        subscription.on_window("m", specific)
        subscription.report("m", event("a", "alarm"))
        subscription.seal_window("m")
        self.assertEqual(len(specific.deliveries), 1)
        self.assertEqual(default.deliveries, [])

    def test_unknown_window_lookup_fails_loudly(self):
        subscription = make_subscription()
        with self.assertRaises(UnknownWindowError):
            subscription.seal_window("nope")
        with self.assertRaises(UnknownWindowError):
            subscription.window("nope")

    def test_windows_do_not_share_samples(self):
        subscription = make_subscription(total_seats=2)
        subscription.report("m1", event("a", "alarm"))
        subscription.report("m2", event("b", "alarm"))
        self.assertEqual(subscription.seal_window("m1").event_ids, ("a",))
        self.assertEqual(subscription.seal_window("m2").event_ids, ("b",))

    def test_seal_all_orders_windows_by_id(self):
        subscription = make_subscription(total_seats=1)
        for window_id in ("m2", "m1"):
            subscription.report(window_id, event(f"e-{window_id}", "alarm"))
        deliveries = subscription.seal_all()
        self.assertEqual([d.window_id for d in deliveries], ["m1", "m2"])

    def test_reporting_to_a_sealed_window_fails(self):
        subscription = make_subscription(total_seats=2)
        subscription.report("m", event("a", "alarm"))
        subscription.seal_window("m")
        with self.assertRaises(WindowClosedError):
            subscription.report("m", event("b", "alarm"))

    def test_report_many_processes_in_order(self):
        subscription = make_subscription(total_seats=2)
        results = subscription.report_many("m", [event("a", "alarm"), event("a", "alarm")])
        self.assertFalse(results[0].duplicate)
        self.assertTrue(results[1].duplicate)

    def test_on_window_without_any_consumer_is_an_error(self):
        subscription = make_subscription()
        with self.assertRaises(SamplingError):
            subscription.on_window("m")

    def test_manual_clock_drives_the_seal_timestamp(self):
        from bus_sampling import ManualClock

        clock = ManualClock(T0)
        subscription = make_subscription(total_seats=1, clock=clock)
        subscription.report("m", event("a", "alarm"))
        clock.advance(seconds=45)
        delivery = subscription.seal_window("m")
        self.assertEqual(delivery.sealed_at, T0.replace(second=45))


class InMemoryBusTests(unittest.TestCase):
    def test_queued_events_are_only_reported_on_flush(self):
        subscription = make_subscription(total_seats=2)
        bus = InMemoryBus(subscription)
        bus.send("m", event("a", "alarm"))
        bus.send("m", event("b", "alarm"))
        self.assertEqual(bus.pending("m"), 2)
        with self.assertRaises(UnknownWindowError):
            subscription.stats("m")  # no window exists until the first report
        bus.flush("m")
        self.assertEqual(bus.pending("m"), 0)
        self.assertEqual(subscription.stats("m").distinct_events, 2)

    def test_seal_flushes_remaining_events_first(self):
        subscription = make_subscription(total_seats=2)
        subscriber = CollectingSubscriber()
        subscription.set_consumer(subscriber)
        bus = InMemoryBus(subscription)
        bus.send("m", event("a", "alarm"))
        delivery = bus.seal("m")
        self.assertEqual(delivery.event_ids, ("a",))
        self.assertEqual(bus.delivered, [delivery])

    def test_different_batch_splits_yield_the_same_delivery(self):
        events = [event(f"e-{i:02d}", "alarm") for i in range(12)]

        def run(batch_sizes):
            subscription = make_subscription(total_seats=4, seed="bus")
            bus = InMemoryBus(subscription)
            cursor = 0
            for size in batch_sizes:
                for item in events[cursor : cursor + size]:
                    bus.send("m", item)
                bus.flush("m")
                cursor += size
            return bus.seal("m").event_ids

        one_at_a_time = run([1] * 12)
        chunks = run([5, 4, 3])
        lump = run([12])
        self.assertEqual(one_at_a_time, chunks)
        self.assertEqual(one_at_a_time, lump)


class SinkTests(WorkspaceTestCase):
    def test_json_lines_sink_writes_one_line_per_sample(self):
        subscription = make_subscription(total_seats=2)
        path = self.tmp_path / "samples.jsonl"
        sink = JsonLinesSink(str(path))
        subscription.set_consumer(sink)
        subscription.report("m", event("a", "alarm", payload={"k": 1}))
        subscription.report("m", event("b", "noise"))
        subscription.seal_window("m")

        lines = path.read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(lines), 2)
        self.assertEqual(sink.written, 2)
        records = {json.loads(line)["event_id"]: json.loads(line) for line in lines}
        self.assertEqual(set(records), {"a", "b"})
        self.assertEqual(records["a"]["window"], "m")
        self.assertEqual(records["a"]["payload"], {"k": 1})
        self.assertIn(records["a"]["seat"], {"reserved", "competitive"})
        # The on-disk order is the delivery order: by rank key.
        keys = [json.loads(line)["rank_key"] for line in lines]
        self.assertEqual(keys, sorted(keys))


class SubscriberTests(unittest.TestCase):
    def test_collecting_subscriber_handles_a_redelivered_window(self):
        subscriber = CollectingSubscriber()
        sample = Sample(
            event_id="a",
            category="alarm",
            identity="a",
            rank_key="0" * 16,
            seat=Seat.RESERVED,
        )
        delivery = Delivery(
            window_id="m", samples=(sample,), sealed_at=T0, total_seats=1
        )
        self.assertEqual(subscriber(delivery), (sample,))
        self.assertEqual(subscriber(delivery), ())


if __name__ == "__main__":
    unittest.main()
