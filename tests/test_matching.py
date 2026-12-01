"""匹配与视图裁剪的纯函数断言。"""
import unittest

from bus.matching import (
    MISSING,
    build_view,
    clause_participates,
    is_visible,
    lookup,
    record_matches,
)
from bus.policy import Clause, Subscription


class LookupTest(unittest.TestCase):
    def test_nested_path(self):
        body = {"a": {"b": {"c": 1}}, "x": 0}
        self.assertEqual(lookup(body, "a.b.c"), 1)
        self.assertEqual(lookup(body, "x"), 0)

    def test_missing_path(self):
        body = {"a": {"b": 1}}
        self.assertIs(lookup(body, "a.z"), MISSING)
        self.assertIs(lookup(body, "nope"), MISSING)
        self.assertIs(lookup(body, "a.b.c"), MISSING)  # 穿过非映射节点


class VisibilityTest(unittest.TestCase):
    def test_exact_and_ancestor(self):
        visible = {"a.b", "c"}
        self.assertTrue(is_visible(visible, "a.b"))
        self.assertTrue(is_visible(visible, "a.b.c"))  # 祖先可见则后代可见
        self.assertTrue(is_visible(visible, "c"))
        self.assertFalse(is_visible(visible, "a"))
        self.assertFalse(is_visible(visible, "a.bc"))  # 前缀不等于祖先
        self.assertFalse(is_visible(visible, "d"))


class ClauseParticipationTest(unittest.TestCase):
    def test_all_paths_present_and_visible(self):
        clause = Clause.of(("kind", "order"), ("meta.region", "cn"))
        body = {"kind": "order", "meta": {"region": "cn"}}
        self.assertTrue(clause_participates(clause, body, {"kind", "meta.region"}))

    def test_missing_path_excludes_clause(self):
        clause = Clause.of(("kind", "order"), ("meta.region", "cn"))
        body = {"kind": "order"}  # meta.region 不存在
        self.assertFalse(
            clause_participates(clause, body, {"kind", "meta.region"})
        )

    def test_invisible_path_excludes_clause(self):
        clause = Clause.of(("kind", "order"), ("meta.region", "cn"))
        body = {"kind": "order", "meta": {"region": "cn"}}
        self.assertFalse(clause_participates(clause, body, {"kind"}))  # region 不可见


class RecordMatchTest(unittest.TestCase):
    def test_or_of_independent_clauses(self):
        sub = Subscription(
            "s",
            (Clause.of(("kind", "order")), Clause.of(("region", "eu"))),
        )
        visible = {"kind", "region"}
        self.assertTrue(record_matches(sub, {"kind": "order"}, visible))
        self.assertTrue(record_matches(sub, {"region": "eu"}, visible))
        self.assertFalse(record_matches(sub, {"kind": "quote", "region": "cn"}, visible))

    def test_and_within_clause(self):
        sub = Subscription("s", (Clause.of(("kind", "order"), ("region", "cn")),))
        visible = {"kind", "region"}
        self.assertFalse(record_matches(sub, {"kind": "order", "region": "eu"}, visible))
        self.assertTrue(record_matches(sub, {"kind": "order", "region": "cn"}, visible))

    def test_invisible_clause_skipped_but_independent_clause_still_matches(self):
        # 撤掉 kind 后，依赖 kind 的子句退出匹配，region 子句独立生效
        sub = Subscription(
            "s",
            (Clause.of(("kind", "order")), Clause.of(("region", "eu"))),
        )
        body = {"kind": "order", "region": "eu"}
        self.assertTrue(record_matches(sub, body, {"kind", "region"}))
        self.assertTrue(record_matches(sub, body, {"region"}))  # 仍命中
        self.assertFalse(record_matches(sub, {"kind": "order", "region": "cn"}, {"region"}))


class BuildViewTest(unittest.TestCase):
    def test_view_trimmed_to_visible_existing_paths(self):
        body = {
            "kind": "order",
            "secret": "s3",
            "payload": {"amount": 5, "note": "n"},
        }
        view = build_view(body, {"kind", "payload.amount", "absent"})
        self.assertEqual(view, {"kind": "order", "payload": {"amount": 5}})

    def test_ancestor_path_includes_subtree(self):
        body = {"payload": {"amount": 5, "note": "n"}}
        self.assertEqual(build_view(body, {"payload"}), body)

    def test_view_is_detached_copy(self):
        body = {"payload": {"amount": 5}}
        view = build_view(body, {"payload"})
        view["payload"]["amount"] = 999
        self.assertEqual(body["payload"]["amount"], 5)


if __name__ == "__main__":
    unittest.main()
