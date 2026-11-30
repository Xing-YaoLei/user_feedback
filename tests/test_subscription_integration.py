"""运行期订阅切换的真实 broker 集成测试。

与 test_integration.py 共用「独立端口 mosquitto」思路；本机未装 mosquitto 时
整模块 skip。验证真实 SUBACK/UNSUBACK 链路上的切换语义：
- 运行中把过滤器集合整体替换后，新过滤器的话题开始入账；
- 被移除过滤器的话题不再入账；
- 切换新组生效前，旧组话题持续可用。
"""
from __future__ import annotations

import json
import shutil
import socket
import subprocess
import time
import uuid

import pytest

from mqtt_telemetry.collector import Collector
from mqtt_telemetry.config import BrokerConfig, CollectorConfig
from mqtt_telemetry.storage import Storage

pytestmark = pytest.mark.skipif(
    shutil.which("mosquitto") is None, reason="本机未安装 mosquitto"
)

TOPIC_A = "telemetry/dev-a/up"
TOPIC_B = "telemetry/dev-b/up"


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture()
def broker(tmp_path):
    port = _free_port()
    conf = tmp_path / "mosq.conf"
    conf.write_text(
        f"listener {port} 127.0.0.1\n"
        "allow_anonymous true\n"
        f"persistence true\npersistence_location {tmp_path}/mosq/\n"
        "max_queued_messages 5000\n"
    )
    proc = subprocess.Popen(
        ["mosquitto", "-c", str(conf)],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    deadline = time.time() + 5
    while time.time() < deadline:
        with socket.socket() as s:
            if s.connect_ex(("127.0.0.1", port)) == 0:
                break
        time.sleep(0.1)
    else:
        proc.terminate()
        pytest.fail("mosquitto 未能在 5s 内就绪")
    yield port
    proc.terminate()
    proc.wait(timeout=5)


@pytest.fixture()
def collector(tmp_path, broker):
    db = tmp_path / f"sub-{uuid.uuid4().hex[:6]}.db"
    storage = Storage(str(db))
    bc = BrokerConfig(port=broker, client_id=f"sub-{uuid.uuid4().hex[:8]}")
    cfg = CollectorConfig(queue_max=128, db_path=str(db), topic=TOPIC_A)
    col = Collector(bc, cfg, storage)
    col.start()
    deadline = time.time() + 5
    while not col.counters.connected and time.time() < deadline:
        time.sleep(0.05)
    yield col, storage, broker
    col.stop()


def wait_until(pred, timeout=8.0, interval=0.05):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if pred():
            return True
        time.sleep(interval)
    return False


def publish(port, topic, boot, seq):
    import paho.mqtt.client as mqtt
    pub = mqtt.Client(callback_api_version=mqtt.CallbackAPIVersion.VERSION2,
                      client_id=f"pub-{uuid.uuid4().hex[:8]}")
    pub.connect("127.0.0.1", port)
    pub.loop_start()
    body = json.dumps({"boot_id": boot, "seq": seq, "device_ts": time.time(),
                       "value": 20.0, "unit": "degC"})
    try:
        pub.publish(topic, body, qos=1).wait_for_publish(timeout=3)
    finally:
        time.sleep(0.1)
        pub.loop_stop()
        pub.disconnect()


def test_runtime_switch_adds_and_removes_filters(collector):
    col, storage, port = collector

    # 初始只订阅 A：B 不落库
    publish(port, TOPIC_B, "b1", 1)
    publish(port, TOPIC_A, "a1", 1)
    assert wait_until(lambda: storage.stats()["measurements_total"] == 1)

    # 运行中整体替换为 {A, B}
    change = col.replace_subscriptions([TOPIC_A, TOPIC_B])
    assert wait_until(lambda: col.subscriptions.current_change.state == "activated")
    assert set(col.subscriptions.effective_filters) == {TOPIC_A, TOPIC_B}

    publish(port, TOPIC_B, "b1", 2)
    assert wait_until(lambda: storage.stats()["measurements_total"] == 2)

    # 再替换为只订阅 B：A 被撤销，A 的新消息不再入账
    col.replace_subscriptions([TOPIC_B])
    assert wait_until(lambda: col.subscriptions.current_change.state == "activated")
    assert col.subscriptions.effective_filters == (TOPIC_B,)
    time.sleep(0.3)  # 等 UNSUBACK 生效
    before = storage.stats()["measurements_total"]
    publish(port, TOPIC_A, "a1", 99)
    publish(port, TOPIC_B, "b1", 3)
    assert wait_until(lambda: storage.stats()["measurements_total"] == before + 1)
    time.sleep(0.4)
    assert storage.stats()["measurements_total"] == before + 1


def test_old_group_usable_until_new_group_activated(collector):
    """新组生效前旧组话题一直可用：发布大量旧组消息，全部落库。"""
    col, storage, port = collector
    col.replace_subscriptions([TOPIC_A, TOPIC_B])
    assert wait_until(lambda: col.subscriptions.current_change.state == "activated")

    for seq in range(1, 6):
        publish(port, TOPIC_A, "a1", seq)
    assert wait_until(lambda: storage.stats()["measurements_total"] == 5)
