"""题面核心场景：策略变更后的筛选与裁剪。

场景：候选进入积压后撤掉某个字段的可见性——
- 有的候选因此离开匹配结果；
- 有的仍因其他字段满足独立规则而发出；
- 但输出一律按领取时的字段范围裁剪；
- 初次投递与失败后的重投都以当次领取的版本为准，同一次领取沿用一个版本。
"""
import unittest

from bus import (
    Broker,
    Clause,
    ManualClock,
    PolicyStore,
    PolicyVersion,
    Subscription,
)

CLAUSES = (Clause.of(("kind", "order")), Clause.of(("region", "eu")))


def policy_v1() -> PolicyVersion:
    return PolicyVersion(
        version=1,
        subscriptions=(Subscription("alice", CLAUSES),),
        visible_fields={"alice": frozenset({"kind", "region", "payload"})},
    )


def policy_v2_kind_revoked() -> PolicyVersion:
    # v2：撤掉 kind 字段的可见性，其余不变
    return PolicyVersion(
        version=2,
        subscriptions=(Subscription("alice", CLAUSES),),
        visible_fields={"alice": frozenset({"region", "payload"})},
    )


class PolicyChangeAfterBacklogTest(unittest.TestCase):
    """候选在积压期间策略升级：领取时按新版本筛选。"""

    def setUp(self):
        self.clock = ManualClock()
        self.policies = PolicyStore()
        self.policies.register(policy_v1())
        self.broker = Broker(self.policies, clock=self.clock, lease_ttl=10.0)
        # r1：只靠 kind 命中；r2：只靠 region 命中；r3：两条都不命中
        self.r1 = self.broker.publish(
            {"kind": "order", "region": "cn", "payload": {"amount": 1}}
        )
        self.r2 = self.broker.publish(
            {"kind": "quote", "region": "eu", "payload": {"amount": 2}}
        )
        self.r3 = self.broker.publish(
            {"kind": "quote", "region": "cn", "payload": {"amount": 3}}
        )

    def test_initial_claim_uses_v1(self):
        claim = self.broker.claim("alice")
        self.assertEqual(claim.policy_version, 1)
        self.assertEqual(
            {d.record_id for d in claim.deliveries}, {self.r1, self.r2}
        )

    def test_claim_after_revocation_filters_with_new_version(self):
        self.policies.register(policy_v2_kind_revoked())
        claim = self.broker.claim("alice")
        self.assertEqual(claim.policy_version, 2)
        # r1 离开匹配结果（kind 不可见 → 子句一退出，region=cn 不命中子句二）
        # r2 仍因 region 满足独立规则而发出
        self.assertEqual([d.record_id for d in claim.deliveries], [self.r2])
        # 输出按领取时（v2）的字段范围裁剪：kind 不再出现
        self.assertEqual(
            claim.deliveries[0].view,
            {"region": "eu", "payload": {"amount": 2}},
        )

    def test_redelivery_after_fail_uses_new_claim_version(self):
        # 初次领取用 v1：r1 的视图里还有 kind
        first = self.broker.claim("alice")
        self.assertEqual(first.policy_version, 1)
        views = {d.record_id: d.view for d in first.deliveries}
        self.assertEqual(views[self.r1]["kind"], "order")
        # 两条都投递失败，回到积压
        for d in first.deliveries:
            self.broker.fail(first.token, d.record_id)
        # 策略升级：撤掉 kind
        self.policies.register(policy_v2_kind_revoked())
        # 重新领取：以当次（v2）版本重新筛选
        second = self.broker.claim("alice")
        self.assertEqual(second.policy_version, 2)
        self.assertEqual([d.record_id for d in second.deliveries], [self.r2])
        self.assertEqual(second.deliveries[0].attempt, 2)  # 是重投
        self.assertNotIn("kind", second.deliveries[0].view)

    def test_redelivery_view_retrimmed_when_record_still_matches(self):
        # r4 同时命中两条独立规则，撤掉 kind 后仍由 region 命中，
        # 但重投视图必须按新版本裁掉 kind
        r4 = self.broker.publish({"kind": "order", "region": "eu"})
        first = self.broker.claim("alice")
        view_v1 = {d.record_id: d.view for d in first.deliveries}[r4]
        self.assertEqual(view_v1, {"kind": "order", "region": "eu"})
        self.broker.fail(first.token, r4)
        self.policies.register(policy_v2_kind_revoked())
        second = self.broker.claim("alice")
        view_v2 = {d.record_id: d.view for d in second.deliveries}[r4]
        self.assertEqual(view_v2, {"region": "eu"})

    def test_redelivery_after_lease_expiry_uses_new_version(self):
        first = self.broker.claim("alice")
        self.assertEqual(len(first.deliveries), 2)
        # 不确认也不失败，租约随手动时钟过期
        self.policies.register(policy_v2_kind_revoked())
        self.clock.advance(11.0)
        second = self.broker.claim("alice")
        self.assertEqual(second.policy_version, 2)
        self.assertEqual([d.record_id for d in second.deliveries], [self.r2])


class SingleClaimSingleVersionTest(unittest.TestCase):
    """同一次领取沿用一个版本：领取后策略变更不影响已生成的投递。"""

    def test_claim_snapshot_is_stable(self):
        clock = ManualClock()
        policies = PolicyStore()
        policies.register(policy_v1())
        broker = Broker(policies, clock=clock, lease_ttl=10.0)
        broker.publish({"kind": "order", "region": "cn"})
        broker.publish({"kind": "quote", "region": "eu"})

        claim = broker.claim("alice")
        # 领取之后、确认之前升级策略
        policies.register(policy_v2_kind_revoked())

        # 本次领取的所有投递都仍是 v1 的视图（kind 未被裁掉）
        self.assertEqual(claim.policy_version, 1)
        self.assertTrue(all("kind" in d.view for d in claim.deliveries))
        # 确认仍然有效（令牌与记录绑定，与版本演进无关）
        for d in claim.deliveries:
            broker.ack(claim.token, d.record_id)
        self.assertEqual(broker.backlog_count(), 0)

    def test_successive_claims_track_versions(self):
        clock = ManualClock()
        policies = PolicyStore()
        policies.register(policy_v1())
        broker = Broker(policies, clock=clock, lease_ttl=10.0)
        broker.publish({"kind": "quote", "region": "eu"})

        first = broker.claim("alice")
        broker.fail(first.token, first.deliveries[0].record_id)
        policies.register(policy_v2_kind_revoked())
        second = broker.claim("alice")

        self.assertEqual((first.policy_version, second.policy_version), (1, 2))
        self.assertNotEqual(first.token, second.token)
        # 两次领取的视图分别按各自版本裁剪
        self.assertIn("kind", first.deliveries[0].view)
        self.assertNotIn("kind", second.deliveries[0].view)


if __name__ == "__main__":
    unittest.main()
