"""Concurrency: cancel and advance racing from separate threads.

The module guarantees a single acceptance point, so under any interleaving
exactly one action wins and the other observes the stored outcome.
"""

from __future__ import annotations

import threading
import unittest

from delayed_publish import NotificationStatus
from support import DelayedPublishTestCase


class ThreadRaceTests(DelayedPublishTestCase):
    def test_exactly_one_action_wins_per_race(self) -> None:
        self.broker.route("orders", "main")
        publisher = self._publisher()

        for round_no in range(50):
            nid = f"n{round_no}"
            publisher.schedule(nid, route="orders", due_at=1_010)
            publisher.clock.set(1_010)

            barrier = threading.Barrier(2)
            outcomes: dict[str, object] = {}

            def do_cancel() -> None:
                barrier.wait()
                outcomes["cancel"] = publisher.cancel(nid)

            def do_advance() -> None:
                barrier.wait()
                outcomes["advance"] = publisher.advance()

            threads = [threading.Thread(target=do_cancel), threading.Thread(target=do_advance)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()

            result = publisher.get(nid)
            delivered = self.broker.message_ids("main").count(nid)
            if result.status is NotificationStatus.DELIVERED:
                self.assertEqual(delivered, 1)
                self.assertFalse(outcomes["cancel"].accepted)
                self.assertEqual(outcomes["cancel"].result, result)
            else:
                self.assertEqual(result.status, NotificationStatus.CANCELLED)
                self.assertEqual(delivered, 0)
                self.assertEqual(outcomes["cancel"].result, result)

            # The stored outcome is stable under repeated queries.
            self.assertEqual(publisher.get(nid), result)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
