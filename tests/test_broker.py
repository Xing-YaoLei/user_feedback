"""领取、确认、租约过期的基础行为断言（手动时钟控制时间）。"""
import unittest

from bus import (
    Broker,
    ClaimError,
    Clause,
    ManualClock,
    PolicyStore,
    PolicyVersion,
    Subscription,
)


def make_policies() -> PolicyStore:
    policies = PolicyStore()
    policies.register(
        PolicyVersion(
            version=1,
            subscriptions=(
                Subscription(
                    "alice",
                    (Clause.of(("kind", "order")), Clause.of(("region", "eu"))),
                ),
            ),
            visible_fields={"alice": frozenset({"kind", "region", "payload"})},
        )
    )
    return policies


class ClaimFlowTest(unittest.TestCase):
    def setUp(self):
        self.clock = ManualClock()
        self.broker = Broker(make_policies(), clock=self.clock, lease_ttl=10.0)

    def test_claim_filters_and_trims_view(self):
        self.broker.publish({"kind": "order", "region": "cn", "secret": "x"})
        self.broker.publish({"kind": "quote", "region": "cn"})
        claim = self.broker.claim("alice")
        self.assertEqual(claim.policy_version, 1)
        self.assertEqual(len(claim.deliveries), 1)
        delivery = claim.deliveries[0]
        self.assertEqual(delivery.attempt, 1)
        # 视图只含可见路径，secret 被裁掉
        self.assertEqual(delivery.view, {"kind": "order", "region": "cn"})

    def test_unknown_subscriber_gets_empty_claim(self):
        self.broker.publish({"kind": "order"})
        claim = self.broker.claim("nobody")
        self.assertEqual(claim.deliveries, ())

    def test_ack_removes_from_backlog(self):
        rid = self.broker.publish({"kind": "order"})
        claim = self.broker.claim("alice")
        self.broker.ack(claim.token, rid)
        self.assertEqual(self.broker.backlog_count(), 0)
        # 已确认的记录不会再次投递
        self.assertEqual(self.broker.claim("alice").deliveries, ())

    def test_unacked_record_stays_leased_until_lease_expires(self):
        self.broker.publish({"kind": "order"})
        self.broker.claim("alice")
        self.assertEqual(self.broker.claim("alice").deliveries, ())  # 租约未到期
        self.clock.advance(11.0)  # 超过 lease_ttl
        redelivery = self.broker.claim("alice")
        self.assertEqual(len(redelivery.deliveries), 1)
        self.assertEqual(redelivery.deliveries[0].attempt, 2)

    def test_fail_returns_record_to_backlog_immediately(self):
        rid = self.broker.publish({"kind": "order"})
        claim = self.broker.claim("alice")
        self.broker.fail(claim.token, rid)
        self.assertEqual(self.broker.backlog_count(), 1)
        again = self.broker.claim("alice")
        self.assertEqual(again.deliveries[0].attempt, 2)

    def test_wrong_token_rejected(self):
        rid = self.broker.publish({"kind": "order"})
        claim = self.broker.claim("alice")
        with self.assertRaises(ClaimError):
            self.broker.ack("claim-999", rid)
        self.broker.ack(claim.token, rid)
        with self.assertRaises(ClaimError):
            self.broker.fail(claim.token, rid)  # 已确认的记录不能再操作

    def test_claim_limit(self):
        for _ in range(3):
            self.broker.publish({"kind": "order"})
        claim = self.broker.claim("alice", limit=2)
        self.assertEqual(len(claim.deliveries), 2)
        self.assertEqual(self.broker.backlog_count(), 1)


class PolicyStoreTest(unittest.TestCase):
    def test_versions_must_increase(self):
        policies = make_policies()
        with self.assertRaises(ValueError):
            policies.register(PolicyVersion(version=1))
        policies.register(PolicyVersion(version=2))
        self.assertEqual(policies.current().version, 2)

    def test_current_without_registration_raises(self):
        with self.assertRaises(LookupError):
            PolicyStore().current()


if __name__ == "__main__":
    unittest.main()
