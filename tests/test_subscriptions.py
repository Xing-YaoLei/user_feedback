"""运行期订阅切换的单元测试（无需 broker，使用可控适配器）。

重点验证需求里的时序语义：
- 新增订阅全部确认前，旧组一直可用；
- 被拒时旧组继续、已获准但未生效的新增项被撤销；
- 断线后重连按当前目标组重新核对；
- 只有当前连接代次 + 当前变更请求 + 当前未决 mid 的 SUBACK 才能推进；
- 两个连接复用同一报文 ID、旧回执先到时，旧组不被误切换。
"""
import pytest

from mqtt_telemetry import subscriptions as subs
from mqtt_telemetry.subscriptions import (
    ABORTED, ACTIVATED, DEFERRED, REJECTED, SUBSCRIBING, SUPERSEDED,
    SubscriptionManager, reason_is_failure, topic_matches,
    validate_topic_filter,
)


class FakeLink:
    """可控 paho 适配器：记录订阅/退订，返回可预测的报文 ID。"""

    def __init__(self, start_mid=0, fail_subscribe=()):
        self.next_mid = start_mid
        self.subscribes = []   # [{filter, qos, mid}]
        self.unsubscribes = []  # [filter]
        self._fail = set(fail_subscribe)

    def subscribe(self, topic_filter, qos):
        if topic_filter in self._fail:
            return (0, None)
        self.next_mid += 1
        record = {"filter": topic_filter, "qos": qos, "mid": self.next_mid}
        self.subscribes.append(record)
        return (0, record["mid"])

    def unsubscribe(self, topic_filter):
        self.unsubscribes.append(topic_filter)
        return (0, None)

    # 辅助：取某过滤器最近一次（或全部）请求的 mid
    def mids_for(self, topic_filter):
        return [r["mid"] for r in self.subscribes if r["filter"] == topic_filter]

    def subscribed_filters(self):
        return [r["filter"] for r in self.subscribes]


def make_manager(filters, link=None, start_mid=0):
    link = link or FakeLink(start_mid=start_mid)
    mgr = SubscriptionManager(filters, link.subscribe, link.unsubscribe)
    return mgr, link


# --------------------------------------------------------------- 主题匹配
def test_topic_matches_rules():
    assert topic_matches("telemetry/+/up", "telemetry/dev-1/up")
    assert not topic_matches("telemetry/+/up", "telemetry/dev-1/down")
    assert topic_matches("telemetry/#", "telemetry/dev-1/up")
    assert topic_matches("telemetry/#", "telemetry")  # # 匹配父级本身
    assert not topic_matches("telemetry/+", "telemetry")  # + 不匹配空层
    assert topic_matches("+", "telemetry")
    assert not topic_matches("#", "$SYS/x")  # 系统主题不被通配符匹配


def test_validate_topic_filter():
    for ok in ("telemetry/+/up", "telemetry/#", "#", "+/up", "a/+/b"):
        validate_topic_filter(ok)
    for bad in ("", "a/#/b", "a/b#", "a/b+/c", "a\x00b"):
        with pytest.raises(ValueError):
            validate_topic_filter(bad)


def test_reason_is_failure_accepts_paho_like_codes():
    assert not reason_is_failure(0)
    assert not reason_is_failure(1)
    assert reason_is_failure(128)
    assert reason_is_failure(None)

    class Code:
        def __init__(self, value):
            self.value = value

        def __str__(self):
            return f"code-{self.value}"

    assert reason_is_failure(Code(128))
    assert not reason_is_failure(Code(1))


# --------------------------------------------------------------- 基本切换
def test_replace_waits_for_all_acks_before_switching():
    mgr, link = make_manager(["telemetry/+/up"])
    mgr.on_connect()
    link.subscribes.clear()  # 忽略重连时恢复旧组的补发订阅

    change = mgr.replace(["telemetry/+/up", "sensors/+/up"])
    assert change.state == SUBSCRIBING
    assert change.added == ("sensors/+/up",)
    assert change.removed == ()
    # 旧组仍然可用，新过滤器尚未纳入接收集合
    assert mgr.effective_filters == ("telemetry/+/up",)
    assert mgr.accepts("telemetry/dev/up")
    assert not mgr.accepts("sensors/dev/up")

    (mid,) = link.mids_for("sensors/+/up")
    mgr.handle_suback(mgr.generation, mid, [1])  # 唯一新增项确认

    assert mgr.current_change.state == ACTIVATED
    assert mgr.effective_filters == ("sensors/+/up", "telemetry/+/up")
    assert mgr.accepts("sensors/dev/up")
    # 无移除项，不应退订任何过滤器
    assert link.unsubscribes == []


def test_switch_enables_new_group_and_then_unsubscribes_removed():
    mgr, link = make_manager(["telemetry/+/up"])
    mgr.on_connect()
    link.subscribes.clear()

    change = mgr.replace(["telemetry/+/up", "plant/+/up"])
    assert mgr.effective_filters == ("telemetry/+/up",)
    (mid,) = link.mids_for("plant/+/up")
    mgr.handle_suback(mgr.generation, mid, [1])
    assert change.state == ACTIVATED

    # 再替换掉旧过滤器，只做移除：无需新增确认即可生效
    change2 = mgr.replace(["plant/+/up"])
    assert change2.state == ACTIVATED
    assert mgr.effective_filters == ("plant/+/up",)
    assert link.unsubscribes == ["telemetry/+/up"]


def test_partial_rejection_keeps_old_group_and_revokes_granted_new():
    mgr, link = make_manager(["telemetry/+/up"])
    mgr.on_connect()
    link.subscribes.clear()

    change = mgr.replace(["telemetry/+/up", "a/+/up", "b/+/up"])
    assert set(change.added) == {"a/+/up", "b/+/up"}
    mid_a = link.mids_for("a/+/up")[-1]
    mid_b = link.mids_for("b/+/up")[-1]

    mgr.handle_suback(mgr.generation, mid_a, [1])  # a 获准，但 b 未决
    assert mgr.effective_filters == ("telemetry/+/up",)
    assert not mgr.accepts("a/dev/up")

    mgr.handle_suback(mgr.generation, mid_b, [128])  # b 被拒 -> 放弃切换
    assert change.state == REJECTED
    assert mgr.effective_filters == ("telemetry/+/up",)
    assert mgr.accepts("telemetry/dev/up")
    assert not mgr.accepts("a/dev/up")
    # 已获准但未生效的 a、被拒的 b 都应被撤销；旧过滤器不退订
    assert set(link.unsubscribes) == {"a/+/up", "b/+/up"}
    assert "telemetry/+/up" not in link.unsubscribes
    # 目标回退到已生效组，不再重试被拒的集合
    assert mgr.target_filters == ("telemetry/+/up",)


def test_disconnect_aborts_change_and_reconnect_rechecks_target():
    mgr, link = make_manager(["telemetry/+/up"])
    mgr.on_connect()
    link.subscribes.clear()

    change = mgr.replace(["telemetry/+/up", "wind/+/up"])
    assert change.state == SUBSCRIBING
    old_mid = link.mids_for("wind/+/up")[-1]

    mgr.on_disconnect()
    assert mgr.current_change.state == ABORTED
    assert mgr.effective_filters == ("telemetry/+/up",)
    # 目标组被保留，等待重连核对
    assert mgr.target_filters == ("telemetry/+/up", "wind/+/up")

    # 旧连接的 SUBACK 迟到：代次已变，不能推进
    generation_before = mgr.generation
    assert mgr.handle_suback(generation_before, old_mid, [1]) is None
    assert mgr.effective_filters == ("telemetry/+/up",)

    # 重连：新代次，恢复旧组并重新核对目标组
    new_gen = mgr.on_connect()
    assert new_gen != generation_before
    assert mgr.effective_filters == ("telemetry/+/up",)  # 仍未切换
    assert mgr.current_change.state == SUBSCRIBING
    assert "telemetry/+/up" in link.subscribed_filters()  # 恢复旧组订阅
    new_mid = link.mids_for("wind/+/up")[-1]

    mgr.handle_suback(new_gen, new_mid, [1])
    assert mgr.current_change.state == ACTIVATED
    assert mgr.effective_filters == ("telemetry/+/up", "wind/+/up")


def test_two_connections_reuse_mid_old_ack_first_keeps_old_group():
    """两个连接复用同一报文 ID，旧回执先到时旧组一直可用，直到新增项确认齐全。"""
    link = FakeLink(start_mid=0)
    mgr = SubscriptionManager(["old/+/up"], link.subscribe, link.unsubscribe)

    gen1 = mgr.on_connect()
    link.subscribes.clear()
    change = mgr.replace(["old/+/up", "new/+/up"])
    assert change.state == SUBSCRIBING
    old_mid = link.mids_for("new/+/up")[-1]
    # 断线：本次变更中止
    mgr.on_disconnect()
    assert change.state == ABORTED

    # 重连，报文 ID 从 1 重新开始（刻意与旧连接的 mid 重叠）
    link.next_mid = 0
    gen2 = mgr.on_connect()
    assert gen2 == gen1 + 1
    # 重新核对目标组，重新发出新增订阅
    assert mgr.current_change.state == SUBSCRIBING
    new_mid = link.mids_for("new/+/up")[-1]
    assert new_mid == old_mid  # 报文 ID 确实被复用

    # 旧连接的回执先到：虽 mid 相同，但代次不对，必须忽略
    assert mgr.handle_suback(gen1, old_mid, [1]) is None
    assert mgr.effective_filters == ("old/+/up",)
    assert not mgr.accepts("new/dev/up")
    # 目标组新增项尚未确认齐全，旧组此刻仍可用
    assert mgr.accepts("old/dev/up")

    # 当前连接的回执后到，才真正切换
    result = mgr.handle_suback(gen2, new_mid, [1])
    assert result is not None and result.state == ACTIVATED
    assert mgr.effective_filters == ("new/+/up", "old/+/up")
    assert mgr.accepts("new/dev/up")


def test_unknown_or_stale_mid_ack_ignored():
    mgr, link = make_manager(["telemetry/+/up"])
    gen = mgr.on_connect()
    link.subscribes.clear()
    mgr.replace(["telemetry/+/up", "x/+/up"])
    # 不存在的 mid
    assert mgr.handle_suback(gen, 9999, [1]) is None
    assert mgr.effective_filters == ("telemetry/+/up",)
    (mid,) = link.mids_for("x/+/up")
    # 错误代次
    assert mgr.handle_suback(gen + 1, mid, [1]) is None
    assert mgr.effective_filters == ("telemetry/+/up",)
    # 正确代次
    assert mgr.handle_suback(gen, mid, [1]) is not None
    assert mgr.effective_filters == ("telemetry/+/up", "x/+/up")


def test_replace_while_disconnected_is_deferred_then_applied_on_connect():
    mgr, link = make_manager(["telemetry/+/up"])
    change = mgr.replace(["other/+/up"])  # 尚未连接
    assert change.state == DEFERRED
    assert mgr.effective_filters == ("telemetry/+/up",)

    gen = mgr.on_connect()
    # 连接后仍先按旧组接收，新增项待确认
    assert mgr.effective_filters == ("telemetry/+/up",)
    assert mgr.current_change.state == SUBSCRIBING
    mid = link.mids_for("other/+/up")[-1]
    mgr.handle_suback(gen, mid, [1])
    assert mgr.effective_filters == ("other/+/up",)
    assert link.unsubscribes == ["telemetry/+/up"]


def test_superseded_request_revokes_only_its_own_new_filters():
    mgr, link = make_manager(["base/+/up"])
    gen = mgr.on_connect()
    link.subscribes.clear()

    first = mgr.replace(["base/+/up", "first/+/up"])
    assert first.state == SUBSCRIBING
    second = mgr.replace(["base/+/up", "second/+/up"])
    assert first.state == SUPERSEDED
    # 被取代请求的 first 被撤销，旧组 base 不退订
    assert "first/+/up" in link.unsubscribes
    assert "base/+/up" not in link.unsubscribes
    assert second.state == SUBSCRIBING
    assert mgr.effective_filters == ("base/+/up",)

    mid = link.mids_for("second/+/up")[-1]
    mgr.handle_suback(gen, mid, [1])
    assert mgr.effective_filters == ("base/+/up", "second/+/up")
    assert not mgr.accepts("first/dev/up")


def test_unchanged_replace_is_noop():
    mgr, link = make_manager(["telemetry/+/up"])
    mgr.on_connect()
    link.subscribes.clear()
    change = mgr.replace(["telemetry/+/up"])
    assert change.state == subs.UNCHANGED
    assert link.subscribes == []
    assert mgr.effective_filters == ("telemetry/+/up",)


def test_replace_supersedes_deferred_request():
    mgr, link = make_manager(["telemetry/+/up"])
    # 尚未连接：第一次请求进入 deferred，未发出任何订阅
    first = mgr.replace(["a/+/up"])
    assert first.state == DEFERRED
    assert link.subscribes == []

    # 连接前再次替换：deferred 请求被取代（不需撤销，因为从未订阅过）
    second = mgr.replace(["b/+/up"])
    assert first.state == SUPERSEDED
    assert second.state == DEFERRED
    assert link.subscribes == []
    assert mgr.target_filters == ("b/+/up",)

    gen = mgr.on_connect()
    mid = link.mids_for("b/+/up")[-1]
    mgr.handle_suback(gen, mid, [1])
    assert mgr.effective_filters == ("b/+/up",)
    assert "a/+/up" not in link.subscribed_filters()


def test_suback_reason_count_mismatch_rejects_change():
    mgr, link = make_manager(["telemetry/+/up"])
    gen = mgr.on_connect()
    link.subscribes.clear()
    change = mgr.replace(["telemetry/+/up", "x/+/up"])
    mid = link.mids_for("x/+/up")[-1]
    # 期望 1 个结果却给了 2 个：不冒进切换，按失败处理
    mgr.handle_suback(gen, mid, [1, 1])
    assert change.state == REJECTED
    assert mgr.effective_filters == ("telemetry/+/up",)
    assert "x/+/up" in link.unsubscribes
