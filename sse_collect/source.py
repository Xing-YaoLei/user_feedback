"""本地可控 SSE 测试源。

用于在没有真实上游的情况下演练采集器的各种边界:
- 历史重放:        按 Last-Event-ID 续传,或从保留期起点全量重放;
- 重复事件:        每条事件额外重发 dups 次(模拟上游重试/多活重复);
- 连接中途截断:    在指定 id 的事件写到一半时直接断开 TCP(只发生一次);
- 历史保留期耗尽:  Last-Event-ID 早于 retention_from 时返回 410 Gone;
- 其他:            心跳、retry 提示、多行 data、无 id 事件、小块分片写入。

GET /stream 支持查询参数覆盖场景配置,例如:
  /stream?history=50&dups=1&truncate_at=10&chunk_bytes=7

多主题单流(一条连接订阅多个主题,例如同时订阅设备告警与状态更新):
  /stream?topic=device-alert&topic=device-status
  /stream?topics=device-alert,device-status
- 每条完整事件带 `topic:` 行,`id:` 是覆盖本次全部主题的向量游标
  (形如 `device-alert=3,device-status=2`),可原样放回 Last-Event-ID,
  恢复本次主题集合中每个主题各自的进度;两个主题可以有相同的本地序号,
  收到谁的事件就只推进谁的位置;
- 某主题的续读位置早于它的保留起点时,不返回 410,而是在流中先发出
  `event: gap` 缺口通知(含主题与最早可读位置),再从该位置续送此主题,
  其他主题仍按自己的位置继续;
- 不声明 topic 时走旧的单主题路径:数字游标、保留期耗尽返回 HTTP 410,
  行为与历史版本完全一致。
"""
from __future__ import annotations

import json
import re
import threading
import time
from dataclasses import dataclass, field, replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

# 主题名只允许 URL/游标中无歧义的字符;向量游标用 "主题=序号" 的逗号拼接表示
TOPIC_RE = re.compile(r"^[A-Za-z0-9_.\-]+$")
_RETENTION_OVERRIDE_RE = re.compile(r"^retention_from\[([^\]]+)\]$")

# 内置的两个下游主题:设备告警、设备状态更新
DEFAULT_TOPICS = ("device-alert", "device-status")


@dataclass
class Scenario:
    history: int = 20            # 每个主题的历史事件总数,本地序号为 "1".."history"
    retention_from: int = 1      # 默认最早保留的历史序号(更早的已被保留期淘汰)
    live: int = 0                # 重放完成后每个主题继续产生的实时事件数(编号接续)
    interval_ms: int = 50        # 事件发送间隔
    heartbeat_ms: int = 0        # 心跳间隔,0 = 不发
    dups: int = 0                # 每条事件额外重复发送次数
    truncate_at: int | None = None   # 在该本地序号的事件写到一半时断开连接(仅一次)
    truncate_bytes: int = 5      # 截断前写出的字节数
    skip: int | None = None      # 完全跳过该序号(制造序号缺口,对所有主题生效)
    idless_every: int = 0        # 每 N 条事件有 1 条不带 id(仅旧的单主题路径)
    multiline_every: int = 0     # 每 N 条事件有 1 条多行 data
    retry_ms: int | None = None  # 在事件中附带 retry: 提示
    chunk_bytes: int = 0         # >0 时按该大小小块写入,模拟网络分块
    # 多主题单流:允许在 /stream 声明的主题集合
    topics: tuple[str, ...] = DEFAULT_TOPICS
    # 各主题独立的保留起点;未列出的主题回退到 retention_from
    retention_from_by_topic: dict[str, int] | None = None

    def with_overrides(self, params: dict[str, list[str]]) -> "Scenario":
        kv = {}
        for key in (
            "history", "retention_from", "live", "interval_ms", "heartbeat_ms",
            "dups", "truncate_at", "truncate_bytes", "skip", "idless_every",
            "multiline_every", "retry_ms", "chunk_bytes",
        ):
            if key in params and params[key] and params[key][0] != "":
                kv[key] = int(params[key][0])
        return replace(self, **kv)

    def retention_for(self, topic: str) -> int:
        """该主题当前的最早保留序号(可被 per-topic 配置覆盖)。"""
        overrides = self.retention_from_by_topic or {}
        return overrides.get(topic, self.retention_from)


def encode_cursor(positions: dict[str, int | None]) -> str:
    """把各主题进度编码为可放进 id:/Last-Event-ID 的向量游标。

    形如 `device-alert=3,device-status=2`;尚无进度的主题不出现,
    重连时缺省即按"从未读过"处理(从保留起点开始)。
    """
    return ",".join(
        f"{topic}={positions[topic]}"
        for topic in sorted(positions)
        if positions[topic] is not None
    )


def decode_cursor(token: str) -> dict[str, int]:
    """解析向量游标;格式非法时抛 ValueError。"""
    out: dict[str, int] = {}
    for part in token.split(","):
        name, sep, value = part.partition("=")
        if (
            not sep or not name or not TOPIC_RE.match(name)
            or not value.lstrip("-").isdigit()
        ):
            raise ValueError(f"invalid cursor fragment: {part!r}")
        out[name] = int(value)
    if not out:
        raise ValueError("empty cursor")
    return out


def parse_topics(params: dict[str, list[str]]) -> list[str]:
    """从 `topic=a&topic=b` 与 `topics=a,b` 两种写法解析主题,保持声明顺序去重。"""
    raw: list[str] = []
    raw.extend(params.get("topic", []))
    for joined in params.get("topics", []):
        raw.extend(piece.strip() for piece in joined.split(","))
    seen: set[str] = set()
    topics: list[str] = []
    for topic in raw:
        if topic and topic not in seen:
            seen.add(topic)
            topics.append(topic)
    return topics


def parse_retention_overrides(params: dict[str, list[str]]) -> dict[str, int]:
    """解析 `retention_from[主题]=K` 形式的 per-topic 保留起点覆盖。"""
    out: dict[str, int] = {}
    for key, vals in params.items():
        m = _RETENTION_OVERRIDE_RE.match(key)
        if m and vals and vals[0] != "":
            out[m.group(1)] = int(vals[0])
    return out


def build_event_block(k: int, sc: Scenario) -> str:
    """构造一条旧单主题事件的原始报文。"""
    lines = []
    if not (sc.idless_every and k % sc.idless_every == 0):
        lines.append(f"id: {k}")
    lines.append("event: tick")
    payload = json.dumps({"seq": k, "message": f"event-{k}"}, ensure_ascii=False)
    if sc.multiline_every and k % sc.multiline_every == 0:
        lines.append(f"data: {payload}")
        lines.append(f'data: {{"continuation": "line2-of-{k}"}}')
    else:
        lines.append(f"data: {payload}")
    if sc.retry_ms:
        lines.append(f"retry: {sc.retry_ms}")
    return "\n".join(lines) + "\n\n"


def build_topic_event_block(
    topic: str, k: int, sc: Scenario, positions: dict[str, int | None]
) -> str:
    """构造一条多主题事件的原始报文。

    与旧格式的区别:多一行 `topic:`,且 `id:` 是覆盖本次全部主题的向量游标。
    多主题路径下每条完整事件都必须可续读,因此 idless_every 在此不生效。
    """
    lines = [f"id: {encode_cursor(positions)}", f"topic: {topic}"]
    lines.append("event: tick")
    payload = json.dumps(
        {"topic": topic, "seq": k, "message": f"event-{topic}-{k}"},
        ensure_ascii=False,
    )
    if sc.multiline_every and k % sc.multiline_every == 0:
        lines.append(f"data: {payload}")
        lines.append(f'data: {{"continuation": "line2-of-{topic}-{k}"}}')
    else:
        lines.append(f"data: {payload}")
    if sc.retry_ms:
        lines.append(f"retry: {sc.retry_ms}")
    return "\n".join(lines) + "\n\n"


def build_gap_block(topic: str, oldest_readable: int) -> str:
    """构造流内缺口通知:某主题的续读位置已早于其保留起点。

    通知本身不带 id(不推进任何主题的游标);客户端据此把该主题的
    预期起点调整为 oldest_readable,后续该主题的事件会从那里续送。
    """
    payload = json.dumps(
        {"topic": topic, "oldest_readable": oldest_readable}, ensure_ascii=False
    )
    return f"event: gap\ndata: {payload}\n\n"


class _SourceState:
    """跨连接共享的一次性状态(截断只发生一次,重连后应能正常续传)。"""

    def __init__(self) -> None:
        self.truncated = False


class SourceHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"  # 关闭连接即结束响应体,便于流式推送

    def log_message(self, *args) -> None:  # 静音
        pass

    def do_GET(self) -> None:
        path, _, qs = self.path.partition("?")
        if path != "/stream":
            self.send_error(404, "only /stream is served")
            return
        params = parse_qs(qs)
        sc: Scenario = self.server.scenario.with_overrides(params)  # type: ignore[attr-defined]
        state: _SourceState = self.server.state  # type: ignore[attr-defined]

        topics = parse_topics(params)
        if not topics:
            self._serve_legacy(sc, state)
        else:
            self._serve_multi(sc, state, params, topics)

    # ---------------------------------------------------------- 旧单主题路径

    def _serve_legacy(self, sc: Scenario, state: _SourceState) -> None:
        """数字游标 + 保留期耗尽 410 的历史行为,逐字保留。"""
        last_id = self.headers.get("Last-Event-ID")
        start = sc.retention_from
        if last_id is not None:
            try:
                lid = int(last_id)
            except ValueError:
                lid = -1
            if lid < sc.retention_from:
                # 请求的历史已被保留期淘汰:明确告知 410,由采集器记录缺口
                self._json_error(410, {
                    "error": "retention_exhausted",
                    "oldest_retained": sc.retention_from,
                    "requested_after": last_id,
                })
                return
            start = lid + 1

        live_base = max(sc.history, start - 1)
        replay_ids = [k for k in range(start, sc.history + 1) if k != sc.skip]
        live_ids = [k for k in range(live_base + 1, live_base + 1 + sc.live) if k != sc.skip]

        if not replay_ids and not live_ids:
            # 没有更多数据:204 告诉客户端不要再重连
            self.send_response(204)
            self.end_headers()
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()

        try:
            last_hb = time.monotonic()
            for k in replay_ids + live_ids:
                block = build_event_block(k, sc)
                if sc.truncate_at == k and not state.truncated:
                    # 写到一半直接断开,模拟网络截断;只发生一次
                    self.wfile.write(block.encode()[: sc.truncate_bytes])
                    self.wfile.flush()
                    state.truncated = True
                    return
                self._write(block, sc)
                for _ in range(sc.dups):  # 重复事件(模拟上游重试造成的重发)
                    self._write(block, sc)
                if sc.heartbeat_ms:
                    now = time.monotonic()
                    if (now - last_hb) * 1000 >= sc.heartbeat_ms:
                        self._write(f": hb {k}\n\n", sc)
                        last_hb = now
                if sc.interval_ms:
                    time.sleep(sc.interval_ms / 1000)
            # 数据发完:若配置了心跳则保持连接持续发心跳,否则直接关闭
            while sc.heartbeat_ms:
                time.sleep(sc.heartbeat_ms / 1000)
                self._write(": hb\n\n", sc)
        except (BrokenPipeError, ConnectionResetError, OSError):
            return  # 客户端断开

    # ---------------------------------------------------------- 多主题单流

    def _serve_multi(
        self,
        sc: Scenario,
        state: _SourceState,
        params: dict[str, list[str]],
        topics: list[str],
    ) -> None:
        # 主题名合法且在场景允许的集合内
        for topic in topics:
            if not TOPIC_RE.match(topic) or topic not in sc.topics:
                self._json_error(400, {
                    "error": "unknown_topic",
                    "topic": topic,
                    "allowed": list(sc.topics),
                })
                return

        overrides = parse_retention_overrides(params)

        def retention_for(topic: str) -> int:
            return overrides.get(topic, sc.retention_for(topic))

        # 解析向量游标:只取本次声明的主题,游标中多余的主题忽略;
        # 游标里没出现的主题视为从未读过(None)。
        positions: dict[str, int | None] = {topic: None for topic in topics}
        token = self.headers.get("Last-Event-ID")
        if token:
            try:
                decoded = decode_cursor(token)
            except ValueError:
                self._json_error(400, {"error": "invalid_cursor", "cursor": token})
                return
            for topic in topics:
                if topic in decoded:
                    positions[topic] = decoded[topic]

        # 为每个主题独立计算:保留起点、续读起点、是否需要缺口通知、事件序号表
        plans: dict[str, dict] = {}
        for topic in topics:
            retention = retention_for(topic)
            pos = positions[topic]
            if pos is not None and pos < retention:
                # 续读位置早于保留起点:流内通知缺口,并从最早可读位置续送
                gap = True
                start = retention
            else:
                gap = False
                start = retention if pos is None else pos + 1
            live_base = max(sc.history, start - 1)
            replay_ids = [k for k in range(start, sc.history + 1) if k != sc.skip]
            live_ids = [
                k for k in range(live_base + 1, live_base + 1 + sc.live)
                if k != sc.skip
            ]
            plans[topic] = {
                "retention": retention,
                "gap": gap,
                "ids": replay_ids + live_ids,
            }

        has_events = any(plan["ids"] for plan in plans.values())
        has_gap = any(plan["gap"] for plan in plans.values())
        if not has_events and not has_gap:
            # 所有主题都没有更多数据:204 告诉客户端不要再重连
            self.send_response(204)
            self.end_headers()
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()

        try:
            # 先按主题声明顺序发缺口通知;通知不带 id,不推进任何主题的游标
            for topic in topics:
                plan = plans[topic]
                if plan["gap"]:
                    self._write(build_gap_block(topic, plan["retention"]), sc)

            # 各主题事件按声明顺序轮流(round-robin)交织;两个主题可以有相同序号,
            # 谁的事件被完整发出,向量游标里就只推进谁的位置。
            iters = {topic: iter(plans[topic]["ids"]) for topic in topics}
            alive = set(topics)
            last_hb = time.monotonic()
            while alive:
                for topic in topics:
                    if topic not in alive:
                        continue
                    try:
                        k = next(iters[topic])
                    except StopIteration:
                        alive.discard(topic)
                        continue
                    positions[topic] = k  # 只推进当前事件所属主题
                    block = build_topic_event_block(topic, k, sc, positions)
                    if sc.truncate_at == k and not state.truncated:
                        # 写到一半直接断开,模拟网络截断;只发生一次
                        self.wfile.write(block.encode()[: sc.truncate_bytes])
                        self.wfile.flush()
                        state.truncated = True
                        return
                    self._write(block, sc)
                    for _ in range(sc.dups):  # 重复事件:同一向量游标重发
                        self._write(block, sc)
                    if sc.heartbeat_ms:
                        now = time.monotonic()
                        if (now - last_hb) * 1000 >= sc.heartbeat_ms:
                            self._write(f": hb {topic}-{k}\n\n", sc)
                            last_hb = now
                    if sc.interval_ms:
                        time.sleep(sc.interval_ms / 1000)
            # 数据发完:若配置了心跳则保持连接持续发心跳,否则直接关闭
            while sc.heartbeat_ms:
                time.sleep(sc.heartbeat_ms / 1000)
                self._write(": hb\n\n", sc)
        except (BrokenPipeError, ConnectionResetError, OSError):
            return  # 客户端断开

    # ---------------------------------------------------------- 工具

    def _json_error(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _write(self, text: str, sc: Scenario) -> None:
        data = text.encode()
        if sc.chunk_bytes > 0:
            for i in range(0, len(data), sc.chunk_bytes):
                self.wfile.write(data[i : i + sc.chunk_bytes])
                self.wfile.flush()
                time.sleep(0.001)
        else:
            self.wfile.write(data)
            self.wfile.flush()


class SourceServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, scenario: Scenario, addr=("127.0.0.1", 0)) -> None:
        super().__init__(addr, SourceHandler)
        self.scenario = scenario
        self.state = _SourceState()

    @property
    def url(self) -> str:
        host, port = self.server_address[:2]
        return f"http://{host}:{port}/stream"

    def start_background(self) -> threading.Thread:
        t = threading.Thread(target=self.serve_forever, name="sse-source", daemon=True)
        t.start()
        return t
