"""Collector 级订阅切换测试：用可控 fake client 驱动 paho 回调，无需 broker。

验证「运行中替换过滤器」入口与接收侧的配合：
- 切换确认前按已生效旧组接收，新增但未确认的过滤器不处理；
- 全部确认后才接收新组；
- 被拒时旧组继续；断线重连后重新核对；
- 已入队消息在切换后继续由工作线程处理。

主题都保持 ``telemetry/<device>/up`` 形态，确保通过协议解析；
用不同 device 的过滤器来区分「旧组/新组」。
"""
import json
import time
import urllib.error
import urllib.request
from types import SimpleNamespace

import pytest

from mqtt_telemetry.collector import Collector
from mqtt_telemetry.config import BrokerConfig, CollectorConfig
from mqtt_telemetry.dashboard import make_server, serve_in_thread
from mqtt_telemetry.storage import Storage
from mqtt_telemetry import subscriptions as subs

A = "telemetry/dev-a/up"
B = "telemetry/dev-b/up"


class FakeClient:
    """最小 paho 客户端替身：记录订阅/退订，返回自增报文 ID。"""

    def __init__(self):
        self.next_mid = 0
        self.subscribes = []
        self.unsubscribes = []

    def subscribe(self, topic, qos=0):
        self.next_mid += 1
        self.subscribes.append((topic, qos, self.next_mid))
        return (0, self.next_mid)

    def unsubscribe(self, topic):
        self.unsubscribes.append(topic)
        return (0, None)

    def mids_for(self, topic_filter):
        return [mid for (t, _q, mid) in self.subscribes if t == topic_filter]

    def subscribed_filters(self):
        return [t for (t, _q, _m) in self.subscribes]


@pytest.fixture()
def make_collector(tmp_path):
    created = []

    def factory(topic=A, initial=()):
        db = tmp_path / "c.db"
        storage = Storage(str(db))
        collector = Collector(
            BrokerConfig(),
            CollectorConfig(topic=topic, initial_topics=tuple(initial),
                            db_path=str(db), queue_max=64),
            storage,
        )
        fake = FakeClient()
        collector.client = fake
        created.append(collector)
        return collector, fake, storage

    yield factory
    for collector in created:
        collector._stop.set()
        if collector._worker.is_alive():
            collector._worker.join(timeout=2)
        collector.storage.close()


def connect(collector, fake, session_present=False):
    collector._on_connect(
        fake, None, SimpleNamespace(session_present=session_present), 0
    )
    return collector.subscriptions.generation


def ack(collector, fake, mid, codes=(1,)):
    collector._on_subscribe(fake, None, mid, list(codes))


def deliver(collector, fake, topic, seq=1, boot="b1", device_ts=1000.0):
    payload = json.dumps({
        "boot_id": boot, "seq": seq, "device_ts": device_ts,
        "value": 20.0, "unit": "degC",
    }).encode()
    collector._on_message(fake, None, SimpleNamespace(
        topic=topic, payload=payload, retain=False))


# --------------------------------------------------------------- 初始组
def test_initial_connect_subscribes_configured_group(make_collector):
    collector, fake, _ = make_collector()
    connect(collector, fake)
    assert fake.subscribed_filters() == [A]
    assert collector.subscriptions.effective_filters == (A,)


def test_initial_topics_override_single_topic(make_collector):
    collector, fake, _ = make_collector(topic=A, initial=[A, B])
    connect(collector, fake)
    assert set(fake.subscribed_filters()) == {A, B}
    deliver(collector, fake, B)
    assert collector.counters.filtered_out == 0
    assert collector._queue.qsize() == 1


# --------------------------------------------------------------- 切换时序
def test_new_filters_not_received_until_all_acked(make_collector):
    collector, fake, _ = make_collector()
    connect(collector, fake)
    fake.subscribes.clear()

    change = collector.replace_subscriptions([A, B])
    assert change.state == subs.SUBSCRIBING

    # 未确认前：新过滤器话题被过滤，旧组话题照常入队
    deliver(collector, fake, B, seq=1)
    deliver(collector, fake, A, seq=2)
    assert collector.counters.filtered_out == 1
    assert collector._queue.qsize() == 1

    (mid,) = fake.mids_for(B)
    ack(collector, fake, mid, [1])
    assert change.state == subs.ACTIVATED

    deliver(collector, fake, B, seq=3)
    assert collector.counters.filtered_out == 1  # 不再增加
    assert collector._queue.qsize() == 2


def test_rejected_change_keeps_old_group_working(make_collector):
    collector, fake, _ = make_collector()
    connect(collector, fake)
    fake.subscribes.clear()

    change = collector.replace_subscriptions([A, B])
    (mid,) = fake.mids_for(B)
    ack(collector, fake, mid, [128])
    assert change.state == subs.REJECTED
    assert collector.subscriptions.effective_filters == (A,)
    assert B in fake.unsubscribes
    assert A not in fake.unsubscribes

    deliver(collector, fake, B)
    deliver(collector, fake, A, seq=2)
    assert collector.counters.filtered_out == 1
    assert collector._queue.qsize() == 1


def test_removed_filter_no_longer_received(make_collector):
    collector, fake, _ = make_collector()
    connect(collector, fake)
    fake.subscribes.clear()

    # 先加入 B
    collector.replace_subscriptions([A, B])
    (mid,) = fake.mids_for(B)
    ack(collector, fake, mid, [1])
    assert collector.subscriptions.effective_filters == (A, B)

    # 再移除 A
    change = collector.replace_subscriptions([B])
    assert change.state == subs.ACTIVATED
    assert A in fake.unsubscribes

    deliver(collector, fake, A)
    deliver(collector, fake, B, seq=2)
    assert collector.counters.filtered_out == 1
    assert collector._queue.qsize() == 1


# --------------------------------------------------------------- 断线
def test_disconnect_mid_switch_then_reconnect_rechecks(make_collector):
    collector, fake, _ = make_collector()
    gen1 = connect(collector, fake)
    fake.subscribes.clear()

    change = collector.replace_subscriptions([A, B])
    assert change.state == subs.SUBSCRIBING
    old_mid = fake.mids_for(B)[-1]

    collector._on_disconnect(fake, None)
    assert change.state == subs.ABORTED
    assert collector.subscriptions.effective_filters == (A,)
    # 旧连接迟到回执（旧代次）被忽略
    assert collector.subscriptions.handle_suback(gen1, old_mid, [1]) is None
    assert collector.subscriptions.effective_filters == (A,)

    # 重连：新代次，重新核对目标组
    fake.subscribes.clear()
    gen2 = connect(collector, fake)
    assert gen2 == gen1 + 1
    assert A in fake.subscribed_filters()  # 恢复旧组
    assert B in fake.subscribed_filters()  # 重新请求新增
    assert collector.subscriptions.effective_filters == (A,)

    new_mid = fake.mids_for(B)[-1]
    ack(collector, fake, new_mid, [1])
    assert collector.subscriptions.effective_filters == (A, B)


# --------------------------------------------------------------- 已入队消息
def test_messages_enqueued_before_switch_are_still_processed(make_collector):
    collector, fake, storage = make_collector()
    connect(collector, fake)

    # 切换前先入队一条旧组消息
    deliver(collector, fake, A, seq=1)
    assert collector._queue.qsize() == 1

    # 发起并完成一次切换
    collector.replace_subscriptions([A, B])
    (mid,) = fake.mids_for(B)
    ack(collector, fake, mid, [1])
    assert collector.subscriptions.effective_filters == (A, B)

    # 启动工作线程，已入队消息应被正常落库
    collector._worker.start()
    deadline = time.time() + 3
    while time.time() < deadline and storage.stats()["measurements_total"] < 1:
        time.sleep(0.02)
    collector._stop.set()
    collector._worker.join(timeout=2)
    assert storage.stats()["measurements_total"] == 1


# --------------------------------------------------------------- 代次/mid 复用
def test_stale_generation_ack_cannot_advance_current_change(make_collector):
    """两个连接复用同一报文 ID：旧代次回执不能推进，旧组直到新增项确认才切。"""
    collector, fake, _ = make_collector()
    gen1 = connect(collector, fake)
    fake.subscribes.clear()

    collector.replace_subscriptions([A, B])
    old_mid = fake.mids_for(B)[-1]
    collector._on_disconnect(fake, None)

    # 重连并复用报文 ID
    fake.next_mid = 0
    gen2 = connect(collector, fake)
    assert gen2 == gen1 + 1
    new_mid = fake.mids_for(B)[-1]
    assert new_mid == old_mid  # 报文 ID 确实重叠

    # 旧连接的回执先到，但代次是旧的：必须被忽略，旧组仍可用
    assert collector.subscriptions.handle_suback(gen1, old_mid, [1]) is None
    assert collector.subscriptions.effective_filters == (A,)
    deliver(collector, fake, B)
    deliver(collector, fake, A, seq=2)
    assert collector.counters.filtered_out == 1
    assert collector._queue.qsize() == 1

    # 当前连接回执生效后才切换
    ack(collector, fake, new_mid, [1])
    assert collector.subscriptions.effective_filters == (A, B)


# --------------------------------------------------------------- HTTP 入口
def test_api_subscriptions_replaces_filters(make_collector):
    collector, fake, storage = make_collector()
    connect(collector, fake)
    httpd = make_server("127.0.0.1", 0, collector, storage)
    port = httpd.server_address[1]
    serve_in_thread(httpd)
    base = f"http://127.0.0.1:{port}/api/subscriptions"
    try:
        with urllib.request.urlopen(base) as r:
            state = json.loads(r.read())
        assert state["effective"] == [A]
        assert state["change"] is None

        req = urllib.request.Request(
            base, data=json.dumps({"filters": [A, B]}).encode(),
            headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req) as r:
            body = json.loads(r.read())
        assert r.status == 202
        assert body["change"]["state"] == subs.SUBSCRIBING
        assert body["change"]["added"] == [B]
        # 切换未确认，已生效组仍是旧组
        assert body["effective"] == [A]

        (mid,) = fake.mids_for(B)
        ack(collector, fake, mid, [1])
        with urllib.request.urlopen(base) as r:
            state = json.loads(r.read())
        assert state["effective"] == [A, B]

        # 非法过滤器 -> 400
        bad = urllib.request.Request(
            base, data=json.dumps({"filters": ["a/#/b"]}).encode(),
            headers={"Content-Type": "application/json"}, method="POST")
        with pytest.raises(urllib.error.HTTPError) as ei:
            urllib.request.urlopen(bad)
        assert ei.value.code == 400
    finally:
        httpd.shutdown()
