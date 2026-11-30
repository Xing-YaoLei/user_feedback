"""多主题单流测试:一条 SSE 连接订阅多个主题。

覆盖:
- 向量游标编解码(encode_cursor/decode_cursor);
- 一条连接里多个主题按本地序号交织,两个主题可有相同序号;
- 每条完整事件带 topic 与可放回 Last-Event-ID 的向量游标,
  断线前收到谁就只推进谁的进度;
- 某主题续读位置早于保留起点:流内发 event:gap(含主题与最早可读位置),
  再从该位置续送,其他主题按各自位置继续;
- 截断后续传:向量游标恢复本次主题集合中每个主题的进度;
- 旧单主题路径仍是数字游标,保留期耗尽仍返回 HTTP 410;
- 非法主题/非法向量游标的 400、全部追平后的 204、小块分片与心跳。
"""
import json
import os
import sys
import time
import unittest
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from sse_collect.sse_parser import SSEParser
from sse_collect.source import (
    Scenario,
    SourceServer,
    decode_cursor,
    encode_cursor,
)

TOPIC_A = "device-alert"
TOPIC_B = "device-status"


def wait_for(cond, timeout=10.0, interval=0.02):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if cond():
            return True
        time.sleep(interval)
    return False


class MultiTopicBase(unittest.TestCase):
    scenario = Scenario()

    def setUp(self):
        self.source = SourceServer(self.scenario)
        self.source.start_background()

    def tearDown(self):
        self.source.shutdown()
        self.source.server_close()

    # ------------------------------------------------------------ 工具

    def open_stream(self, query="", last_event_id=None):
        headers = {}
        if last_event_id is not None:
            headers["Last-Event-ID"] = last_event_id
        url = self.source.url + query
        return urllib.request.urlopen(urllib.request.Request(url, headers=headers),
                                      timeout=10)

    def read_events(self, query="", last_event_id=None, stop_after=None):
        """读取整条流(连接关闭为止),或在收到 stop_after 条事件后主动断开。"""
        resp = self.open_stream(query, last_event_id)
        parser = SSEParser()
        out = []
        try:
            while True:
                if stop_after is not None and len(out) >= stop_after:
                    break
                chunk = resp.read(4096)
                if not chunk:
                    break
                for msg in parser.feed(chunk.decode("utf-8")):
                    if msg.kind == "event":
                        out.append(msg)
                        if stop_after is not None and len(out) >= stop_after:
                            break
        finally:
            resp.close()
        return out

    def read_http_error(self, query="", last_event_id=None):
        try:
            self.open_stream(query, last_event_id)
        except urllib.error.HTTPError as e:
            body = e.read()
            payload = json.loads(body.decode("utf-8"))
            return e.code, payload
        self.fail("expected HTTPError")


class TestCursorCodec(unittest.TestCase):
    def test_roundtrip(self):
        positions = {TOPIC_A: 3, TOPIC_B: 2}
        token = encode_cursor(positions)
        self.assertEqual(token, f"{TOPIC_A}=3,{TOPIC_B}=2")
        self.assertEqual(decode_cursor(token), positions)

    def test_none_positions_omitted(self):
        token = encode_cursor({TOPIC_A: 1, TOPIC_B: None})
        self.assertEqual(token, f"{TOPIC_A}=1")
        self.assertEqual(decode_cursor(token), {TOPIC_A: 1})

    def test_invalid_cursor_rejected(self):
        for bad in ("", "device-alert", "device-alert=,x=1", "bad topic=1",
                    "device-alert=abc", "=", "a=1,,b=2"):
            with self.assertRaises(ValueError):
                decode_cursor(bad)


class TestMultiTopicStream(MultiTopicBase):
    scenario = Scenario(history=4, interval_ms=0)

    def test_topics_interleave_and_each_advances_own_position(self):
        msgs = self.read_events(f"?topic={TOPIC_A}&topic={TOPIC_B}")
        # 4 条/主题 × 2 主题;按声明顺序 round-robin
        self.assertEqual(len(msgs), 8)
        expected_topic = [TOPIC_A, TOPIC_B] * 4
        expected_seq = [1, 1, 2, 2, 3, 3, 4, 4]  # 两个主题可以有相同本地序号
        self.assertEqual([m.topic for m in msgs], expected_topic)
        for msg, seq in zip(msgs, expected_seq):
            self.assertEqual(json.loads(msg.data)["seq"], seq)

        # 每条完整事件都有可放回 Last-Event-ID 的向量游标,且只推进本主题
        self.assertEqual(decode_cursor(msgs[0].event_id), {TOPIC_A: 1})
        self.assertEqual(decode_cursor(msgs[1].event_id),
                         {TOPIC_A: 1, TOPIC_B: 1})
        self.assertEqual(decode_cursor(msgs[2].event_id),
                         {TOPIC_A: 2, TOPIC_B: 1})  # 收到 A 的 2,只推进 A
        last = decode_cursor(msgs[-1].event_id)
        self.assertEqual(last, {TOPIC_A: 4, TOPIC_B: 4})

    def test_comma_separated_topics_same_result(self):
        msgs = self.read_events(f"?topics={TOPIC_A},{TOPIC_B}")
        self.assertEqual([m.topic for m in msgs],
                         [TOPIC_A, TOPIC_B] * 4)

    def test_resume_with_vector_cursor_restores_each_topic(self):
        # 模拟断线前只完整收到了 A=2、B=1(第 3 条事件后的游标)
        token = encode_cursor({TOPIC_A: 2, TOPIC_B: 1})
        msgs = self.read_events(
            f"?topic={TOPIC_A}&topic={TOPIC_B}", last_event_id=token
        )
        # A 从 3 续送,B 从 2 续送,各自独立
        self.assertEqual(
            [(m.topic, json.loads(m.data)["seq"]) for m in msgs],
            [(TOPIC_A, 3), (TOPIC_B, 2),
             (TOPIC_A, 4), (TOPIC_B, 3), (TOPIC_B, 4)],
        )
        # 重连后的第一条事件仍携带覆盖全部主题的完整向量游标
        self.assertEqual(decode_cursor(msgs[0].event_id),
                         {TOPIC_A: 3, TOPIC_B: 1})

    def test_single_topic_subscription_uses_vector_cursor(self):
        msgs = self.read_events(f"?topic={TOPIC_B}")
        self.assertEqual({m.topic for m in msgs}, {TOPIC_B})
        self.assertEqual([json.loads(m.data)["seq"] for m in msgs], [1, 2, 3, 4])
        self.assertEqual(decode_cursor(msgs[-1].event_id), {TOPIC_B: 4})
        # 用最后一条事件的 id 续读:已追平,204(urllib 对 2xx 不抛异常)
        resp = self.open_stream(f"?topic={TOPIC_B}",
                                last_event_id=msgs[-1].event_id)
        self.assertEqual(resp.status, 204)
        resp.close()


class TestGapNotification(MultiTopicBase):
    scenario = Scenario(
        history=8,
        interval_ms=0,
        retention_from_by_topic={TOPIC_A: 5, TOPIC_B: 1},
    )

    def test_stale_topic_emits_gap_then_resumes_other_topic_continues(self):
        # A 的游标在 2,早于 A 的保留起点 5;B 的游标在 3,仍然可读
        token = encode_cursor({TOPIC_A: 2, TOPIC_B: 3})
        msgs = self.read_events(f"?topic={TOPIC_A}&topic={TOPIC_B}",
                                last_event_id=token)
        # 流内缺口通知:带主题与最早可读位置;不是 410,连接保持
        gap = msgs[0]
        self.assertEqual(gap.event, "gap")
        self.assertIsNone(gap.event_id)  # 通知不推进任何主题的游标
        self.assertEqual(json.loads(gap.data),
                         {"topic": TOPIC_A, "oldest_readable": 5})

        rest = [(m.topic, json.loads(m.data)["seq"]) for m in msgs[1:]]
        # A 从保留起点 5 续送;B 仍按自己的位置 3 之后(即 4)继续
        self.assertEqual(rest, [
            (TOPIC_A, 5), (TOPIC_B, 4),
            (TOPIC_A, 6), (TOPIC_B, 5),
            (TOPIC_A, 7), (TOPIC_B, 6),
            (TOPIC_A, 8), (TOPIC_B, 7),
            (TOPIC_B, 8),
        ])
        # 缺口之后 A 的第一条事件,游标从 5 开始(旧位置 2 不再出现)
        first_a = next(m for m in msgs if m.topic == TOPIC_A)
        self.assertEqual(decode_cursor(first_a.event_id),
                         {TOPIC_A: 5, TOPIC_B: 3})

    def test_gap_emitted_even_when_other_topic_is_caught_up(self):
        # B 已追平(8),只有 A 需要补缺口与续送
        token = encode_cursor({TOPIC_A: 2, TOPIC_B: 8})
        msgs = self.read_events(f"?topic={TOPIC_A}&topic={TOPIC_B}",
                                last_event_id=token)
        self.assertEqual(json.loads(msgs[0].data)["topic"], TOPIC_A)
        self.assertEqual(msgs[0].event, "gap")
        self.assertEqual(
            [(m.topic, json.loads(m.data)["seq"]) for m in msgs[1:]],
            [(TOPIC_A, 5), (TOPIC_A, 6), (TOPIC_A, 7), (TOPIC_A, 8)],
        )

    def test_retention_override_query_parameter(self):
        # 通过查询参数把 B 的保留起点临时提到 6
        from urllib.parse import quote
        q = f"?topic={TOPIC_A}&topic={TOPIC_B}&" + quote("retention_from[device-status]",
                                                          safe="") + "=6"
        # 场景里 A 的保留起点是 5;游标 A=7 仍可读,只有 B=2 被临时保留起点淘汰
        token = encode_cursor({TOPIC_A: 7, TOPIC_B: 2})
        msgs = self.read_events(q, last_event_id=token)
        gap_topics = {json.loads(m.data)["topic"]
                      for m in msgs if m.event == "gap"}
        self.assertEqual(gap_topics, {TOPIC_B})
        gap = next(m for m in msgs if m.event == "gap")
        self.assertEqual(json.loads(gap.data)["oldest_readable"], 6)


class TestTruncateVectorResume(MultiTopicBase):
    scenario = Scenario(history=4, interval_ms=0, truncate_at=2,
                        truncate_bytes=5)

    def test_truncated_event_resumed_per_topic_from_vector_cursor(self):
        first = self.read_events(f"?topic={TOPIC_A}&topic={TOPIC_B}", stop_after=2)
        # 前两条完整事件:A=1、B=1;随后 A=2 被截断,连接断开
        self.assertEqual([m.topic for m in first], [TOPIC_A, TOPIC_B])
        token = first[-1].event_id  # 客户端断线前最后确认的向量游标
        self.assertEqual(decode_cursor(token), {TOPIC_A: 1, TOPIC_B: 1})

        # 截断只发生一次:重连后两个主题都从向量游标恢复,A 从 2 续送
        second = self.read_events(f"?topic={TOPIC_A}&topic={TOPIC_B}",
                                  last_event_id=token)
        self.assertEqual(
            [(m.topic, json.loads(m.data)["seq"]) for m in second],
            [(TOPIC_A, 2), (TOPIC_B, 2),
             (TOPIC_A, 3), (TOPIC_B, 3),
             (TOPIC_A, 4), (TOPIC_B, 4)],
        )


class TestLegacyPathUnchanged(MultiTopicBase):
    scenario = Scenario(history=6, retention_from=4, interval_ms=0)

    def test_numeric_cursor_still_works(self):
        msgs = self.read_events(last_event_id="4")
        self.assertEqual([m.event_id for m in msgs], ["5", "6"])
        self.assertTrue(all(m.topic is None for m in msgs))  # 旧流不带 topic

    def test_retention_exhausted_still_410(self):
        code, payload = self.read_http_error(last_event_id="2")
        self.assertEqual(code, 410)
        self.assertEqual(payload["error"], "retention_exhausted")
        self.assertEqual(payload["oldest_retained"], 4)


class TestRequestValidation(MultiTopicBase):
    scenario = Scenario(history=3, interval_ms=0)

    def test_unknown_topic_rejected(self):
        code, payload = self.read_http_error("?topic=no-such-topic")
        self.assertEqual(code, 400)
        self.assertEqual(payload["error"], "unknown_topic")
        self.assertEqual(payload["allowed"], list(Scenario().topics))

    def test_invalid_vector_cursor_rejected(self):
        code, payload = self.read_http_error(
            f"?topic={TOPIC_A}", last_event_id="not-a-vector"
        )
        self.assertEqual(code, 400)
        self.assertEqual(payload["error"], "invalid_cursor")

    def test_caught_up_all_topics_returns_204(self):
        token = encode_cursor({TOPIC_A: 3, TOPIC_B: 3})
        resp = self.open_stream(f"?topic={TOPIC_A}&topic={TOPIC_B}",
                                last_event_id=token)
        self.assertEqual(resp.status, 204)
        resp.close()


class TestChunkedAndHeartbeat(MultiTopicBase):
    scenario = Scenario(history=3, interval_ms=0, chunk_bytes=4,
                        heartbeat_ms=1)

    def test_small_chunks_and_heartbeats(self):
        resp = self.open_stream(f"?topic={TOPIC_A}&topic={TOPIC_B}")
        parser = SSEParser()
        events, heartbeats = [], 0
        try:
            while len(events) < 6:
                chunk = resp.read(64)
                if not chunk:
                    break
                for msg in parser.feed(chunk.decode("utf-8")):
                    if msg.kind == "heartbeat":
                        heartbeats += 1
                    else:
                        events.append(msg)
        finally:
            resp.close()
        self.assertEqual(len(events), 6)  # 小块分片下事件仍然完整
        self.assertGreater(heartbeats, 0)
        self.assertEqual(
            decode_cursor(events[-1].event_id),
            {TOPIC_A: 3, TOPIC_B: 3},
        )


if __name__ == "__main__":
    unittest.main()
