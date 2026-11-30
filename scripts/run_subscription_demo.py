"""运行期订阅过滤器切换演示（无需 broker、不依赖真实网络）。

用可控适配器模拟 broker 行为，展示需求中的关键时序：
1. 切换前按旧组接收，已入队消息继续处理；
2. 新增订阅全部确认前旧组一直可用，确认后才启用新组并撤销移除项；
3. 订阅被拒时旧组继续，已获准但未生效的新增项被撤销；
4. 断线后重连按当前目标组重新核对；
5. 两个连接复用同一报文 ID、旧回执先到时，旧组不被误切换。

运行： .venv/bin/python scripts/run_subscription_demo.py
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from mqtt_telemetry import subscriptions as subs
from mqtt_telemetry.subscriptions import SubscriptionManager


class ScriptedBroker:
    """可编排的适配器：按脚本决定订阅是否被接受，并记录所有请求。"""

    def __init__(self):
        self.next_mid = 0
        self.requests = []          # (kind, filter, mid)
        self.reject = set()         # 需要拒绝的过滤器

    def subscribe(self, topic_filter, qos):
        self.next_mid += 1
        self.requests.append(("sub", topic_filter, self.next_mid))
        return (0, self.next_mid)

    def unsubscribe(self, topic_filter):
        self.requests.append(("unsub", topic_filter, None))
        return (0, None)

    def mid_for(self, topic_filter):
        return [mid for (k, f, mid) in self.requests
                if k == "sub" and f == topic_filter][-1]


def show(title):
    print(f"\n== {title} ==")


def main() -> None:
    broker = ScriptedBroker()
    mgr = SubscriptionManager(
        ["telemetry/+/up"], broker.subscribe, broker.unsubscribe)
    gen = mgr.on_connect()
    print("连接代次", gen, "已生效组", mgr.effective_filters)

    show("1) 发起切换：加入 sensors/+/up")
    change = mgr.replace(["telemetry/+/up", "sensors/+/up"])
    print("状态", change.state, "新增", change.added)
    print("旧组仍可用:", mgr.accepts("telemetry/dev/up"))
    print("新增尚未生效:", not mgr.accepts("sensors/dev/up"))

    mid = broker.mid_for("sensors/+/up")
    mgr.handle_suback(gen, mid, [1])
    print("确认后状态", change.state, "已生效组", mgr.effective_filters)

    show("2) 断线重连后按目标组重新核对")
    change = mgr.replace(["telemetry/+/up", "wind/+/up"])
    print("切换中：", change.state, "新增", change.added)
    mgr.on_disconnect()
    print("断线后变更状态", change.state, "（目标组保留）", mgr.target_filters)
    gen = mgr.on_connect()
    print("重连代次", gen, "重新发起变更", mgr.current_change.state)
    mid = broker.mid_for("wind/+/up")
    mgr.handle_suback(gen, mid, [1])
    print("确认后已生效组", mgr.effective_filters)

    show("3) 两个连接复用同一报文 ID，旧回执先到")
    broker2 = ScriptedBroker()
    mgr2 = SubscriptionManager(["old/+/up"], broker2.subscribe, broker2.unsubscribe)
    g1 = mgr2.on_connect()
    broker2.requests.clear()
    mgr2.replace(["old/+/up", "new/+/up"])
    old_mid = broker2.mid_for("new/+/up")
    mgr2.on_disconnect()
    broker2.next_mid = 0                      # 报文 ID 复用
    g2 = mgr2.on_connect()
    new_mid = broker2.mid_for("new/+/up")
    print(f"旧连接 mid={old_mid} 新连接 mid={new_mid}（复用同一 ID）")
    print("旧回执先到（代次不符）被忽略:", mgr2.handle_suback(g1, old_mid, [1]) is None)
    print("此刻旧组仍可用:", mgr2.accepts("old/dev/up"),
          "新组未启用:", not mgr2.accepts("new/dev/up"))
    mgr2.handle_suback(g2, new_mid, [1])
    print("当前回执到达后已生效组", mgr2.effective_filters,
          "新组可用:", mgr2.accepts("new/dev/up"))

    show("4) 订阅被拒：旧组继续，已获准的未生效项被撤销")
    broker3 = ScriptedBroker()
    mgr3 = SubscriptionManager(["base/+/up"], broker3.subscribe, broker3.unsubscribe)
    g = mgr3.on_connect()
    broker3.requests.clear()
    ch = mgr3.replace(["base/+/up", "a/+/up", "b/+/up"])
    mgr3.handle_suback(g, broker3.mid_for("a/+/up"), [1])   # a 获准
    mgr3.handle_suback(g, broker3.mid_for("b/+/up"), [128])  # b 被拒
    print("变更状态", ch.state, "已生效组", mgr3.effective_filters)
    revoked = [f for (k, f, _m) in broker3.requests if k == "unsub"]
    print("被撤销的未生效订阅", sorted(revoked), "（旧组 base 未被撤销）")

    print("\n演示结束：所有行为均由本地可控适配器完成，无需真实 broker。")


if __name__ == "__main__":
    main()
