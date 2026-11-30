"""运行期主题过滤器集合切换。

本模块不依赖 paho，方便用可控适配器（fake adapter）单独驱动与测试。
术语约定：

``effective``（已生效组）
    当前真正据此接收消息的过滤器集合。切换过程中它保持为旧组，
    直到新增订阅全部被 broker 确认。
``target``（目标组）
    调用方最近一次 ``replace()`` 期望的过滤器集合。断线重连后按它重新核对。
``change``（变更请求）
    一次从 ``effective`` 走向 ``target`` 的请求，带自增 ``request_id``、
    所属 ``generation``（连接代次）以及待确认的 ``mid -> filters``。

必须保持的语义：

1. 新增订阅全部确认（SUBACK 均为成功）后才启用新组；
   启用新组之后才撤销已移除的过滤器。
2. 切换完成前 ``effective`` 不变，消息仍按旧组接收；本模块从不触碰
   接收队列，已经入队的消息由工作线程继续处理。
3. 任一新增订阅被 broker 拒绝：放弃本次切换，``target`` 回退到 ``effective``，
   旧组继续工作，并撤销已获准但未生效的新增订阅。
4. 切换中断线：保留 ``target``，本次变更置为 ``aborted``；
   重连（新代次）后按当前 ``target`` 重新核对并重新发起。
5. 只有「当前连接代次 + 当前变更请求 + 当前未决 mid」的 SUBACK 才能推进状态机。
   旧代次迟到的回执（哪怕报文 ID 相同）一律忽略。
"""
from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Iterable, Sequence

log = logging.getLogger("subscriptions")

DEFAULT_QOS = 1

# FilterChange.state 取值
DEFERRED = "deferred"        # 未连接：目标已记录，等待重连核对
SUBSCRIBING = "subscribing"  # 新增订阅已发出，等待确认
ACTIVATED = "activated"      # 新增项全部确认，新组已生效
REJECTED = "rejected"        # broker 拒绝新增订阅，放弃切换，旧组继续
ABORTED = "aborted"          # 切换过程中断线，等待重连后重新核对
SUPERSEDED = "superseded"    # 被后续 replace() 取代
FAILED = "failed"            # 订阅报文发送失败，放弃切换
UNCHANGED = "unchanged"      # 目标与当前一致，未产生变更

PENDING_STATES = frozenset({DEFERRED, SUBSCRIBING})


# ---------------------------------------------------------------- 主题匹配
def validate_topic_filter(topic_filter: str) -> None:
    """校验单条 MQTT 主题过滤器语法，非法时抛 ValueError。"""
    if not isinstance(topic_filter, str):
        raise ValueError(
            f"主题过滤器必须是字符串，收到 {type(topic_filter).__name__}")
    if not topic_filter:
        raise ValueError("主题过滤器不能为空")
    if "\x00" in topic_filter:
        raise ValueError(f"主题过滤器不能包含 NUL：{topic_filter!r}")

    levels = topic_filter.split("/")
    for index, level in enumerate(levels):
        if "#" in level:
            if level != "#":
                raise ValueError(f"通配符 # 必须独占一层：{topic_filter!r}")
            if index != len(levels) - 1:
                raise ValueError(f"通配符 # 必须是最后一层：{topic_filter!r}")
        if "+" in level and level != "+":
            raise ValueError(f"通配符 + 必须独占一层：{topic_filter!r}")


def topic_matches(topic_filter: str, topic: str) -> bool:
    """判断主题是否命中过滤器（实现 MQTT 3.1.1/5.0 的层级匹配规则）。"""
    if topic.startswith("$") and topic_filter[:1] in ("#", "+"):
        # 以 $ 开头的系统主题不被第 1 层的通配符匹配
        return False

    filter_levels = topic_filter.split("/")
    topic_levels = topic.split("/")
    index = 0
    while index < len(filter_levels):
        level = filter_levels[index]
        if level == "#":
            return True
        if index >= len(topic_levels):
            return False
        if level != "+" and level != topic_levels[index]:
            return False
        index += 1
    return index == len(topic_levels)


def reason_is_failure(reason) -> bool:
    """SUBACK 中单个 reason code 是否表示失败/未获准。"""
    if reason is None:
        return True
    if isinstance(reason, bool):
        return reason
    if isinstance(reason, int):
        return reason >= 0x80
    value = getattr(reason, "value", None)
    if isinstance(value, int):
        return value >= 0x80
    failure = getattr(reason, "is_failure", None)
    if isinstance(failure, bool):
        return failure
    try:
        return int(reason) >= 0x80
    except (TypeError, ValueError):
        return True


def _reason_text(reason) -> str:
    if reason is None:
        return "no reason code"
    return f"{getattr(reason, 'value', reason)}:{reason}"


def _as_codes(reason_codes) -> list:
    if reason_codes is None:
        return []
    if isinstance(reason_codes, (list, tuple)):
        return list(reason_codes)
    return [reason_codes]


# ---------------------------------------------------------------- 变更请求
@dataclass
class FilterChange:
    request_id: int
    generation: int
    target: tuple[str, ...]
    added: tuple[str, ...]
    removed: tuple[str, ...]
    state: str
    pending: dict[int, tuple[str, ...]] = field(default_factory=dict)
    granted: list[str] = field(default_factory=list)
    rejected: dict[str, str] = field(default_factory=dict)
    note: str = ""
    created_ts: float = field(default_factory=time.time)
    completed_ts: float | None = None

    @property
    def is_pending(self) -> bool:
        return self.state in PENDING_STATES

    @property
    def is_complete(self) -> bool:
        return self.state in (ACTIVATED, REJECTED, FAILED, SUPERSEDED)

    def as_dict(self) -> dict:
        return {
            "request_id": self.request_id,
            "generation": self.generation,
            "target": list(self.target),
            "added": list(self.added),
            "removed": list(self.removed),
            "state": self.state,
            "pending_mids": sorted(self.pending),
            "granted": list(self.granted),
            "rejected": dict(self.rejected),
            "note": self.note,
            "created_ts": self.created_ts,
            "completed_ts": self.completed_ts,
        }


class SubscriptionManager:
    """管理「一组主题过滤器」与 broker 之间的订阅切换状态机。

    ``subscribe`` / ``unsubscribe`` 是适配器函数，签名与 paho 对齐：
    ``subscribe(filter, qos) -> (rc, mid)``、``unsubscribe(filter) -> (rc, mid)``。
    返回的 mid 为 ``None`` 或 rc 非 0 视为发送失败。
    """

    def __init__(
        self,
        initial_filters: Iterable[str],
        subscribe: Callable[[str, int], tuple],
        unsubscribe: Callable[[str], tuple],
        qos: int = DEFAULT_QOS,
    ):
        filters = self._normalize(initial_filters)
        self._subscribe = subscribe
        self._unsubscribe = unsubscribe
        self._qos = qos
        self._lock = threading.RLock()

        self._effective: set[str] = set(filters)
        self._target: set[str] = set(filters)
        self._generation = 0
        self._connected = False
        self._request_seq = 0
        self._change: FilterChange | None = None
        # 当前连接上为「恢复旧组」而补发的订阅：mid -> filter
        self._refresh_pending: dict[int, str] = {}
        # 尽力维护的 broker 端订阅集合（用于诊断）
        self._broker_filters: set[str] = set()

    # ------------------------------------------------------------ 只读视图
    @property
    def effective_filters(self) -> tuple[str, ...]:
        with self._lock:
            return tuple(sorted(self._effective))

    @property
    def target_filters(self) -> tuple[str, ...]:
        with self._lock:
            return tuple(sorted(self._target))

    @property
    def generation(self) -> int:
        with self._lock:
            return self._generation

    @property
    def connected(self) -> bool:
        with self._lock:
            return self._connected

    @property
    def current_change(self) -> FilterChange | None:
        with self._lock:
            return self._change

    def accepts(self, topic: str) -> bool:
        """按已生效组判断主题是否应在当前时刻处理。

        ``_effective`` 仅在整组新增订阅确认齐全后一次性切换，所以这里
        天然保证「新增项确认齐全前，旧组一直可用」；被移除的过滤器在
        切换完成前仍属于旧组，照常接收。
        """
        with self._lock:
            return any(topic_matches(f, topic) for f in self._effective)

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "generation": self._generation,
                "connected": self._connected,
                "effective": sorted(self._effective),
                "target": sorted(self._target),
                "broker_filters": sorted(self._broker_filters),
                "refresh_pending_mids": sorted(self._refresh_pending),
                "change": self._change.as_dict() if self._change else None,
            }

    # ------------------------------------------------------------ 连接生命周期
    def on_connect(self) -> int:
        """连接建立：开启新代次，恢复旧组订阅并核对目标组。返回新代次。"""
        with self._lock:
            self._generation += 1
            self._connected = True
            self._refresh_pending.clear()
            self._broker_filters = set()

            # 新连接上重新建立「已生效组」的订阅，保证切换前旧组一直可用。
            for topic_filter in sorted(self._effective):
                mid = self._send_subscribe(topic_filter)
                if mid is None:
                    log.warning("恢复旧组订阅失败: %s", topic_filter)
                    continue
                self._refresh_pending[mid] = topic_filter
                self._broker_filters.add(topic_filter)

            # 按当前目标组核对：若与已生效组不同，重新发起变更。
            # 目标与已生效组一致时（常见重连），不制造新的变更记录。
            if self._target != self._effective:
                change = self._begin_change(self._target)
                log.info(
                    "连接代次 %d 建立：effective=%s target=%s change=%s",
                    self._generation, sorted(self._effective),
                    sorted(self._target), change.state,
                )
            else:
                log.info(
                    "连接代次 %d 建立：effective=target=%s，无需切换",
                    self._generation, sorted(self._effective),
                )
            return self._generation

    def on_disconnect(self) -> None:
        """连接断开：中止未完成变更，保留目标组等待重连核对。"""
        with self._lock:
            self._connected = False
            self._refresh_pending.clear()
            self._broker_filters.clear()
            change = self._change
            if change is not None and change.is_pending:
                change.state = ABORTED
                change.note = "切换过程中断线，重连后按当前目标组重新核对"
                change.completed_ts = time.time()
                change.pending.clear()
                log.warning(
                    "代次 %d 变更 #%d 因断线中止（effective 保持 %s，target=%s）",
                    change.generation, change.request_id,
                    sorted(self._effective), sorted(self._target),
                )

    # ------------------------------------------------------------ 运行期切换入口
    def replace(self, filters: Iterable[str]) -> FilterChange:
        """把目标过滤器集合整体替换为 ``filters``。

        返回描述本次请求的 :class:`FilterChange`。未连接时状态为
        ``deferred``，连接建立后自动按目标组核对。
        """
        normalized = self._normalize(filters)
        with self._lock:
            new_target = set(normalized)
            if new_target == self._target:
                return FilterChange(
                    request_id=self._request_seq,
                    generation=self._generation,
                    target=tuple(normalized),
                    added=(),
                    removed=(),
                    state=UNCHANGED,
                    note="目标与当前目标一致，无需切换",
                )

            # 旧请求被取代：清理它已请求、但不属于新目标的订阅。
            previous = self._change
            if previous is not None and previous.is_pending:
                previous.state = SUPERSEDED
                previous.note = "被新的替换请求取代"
                previous.completed_ts = time.time()
                lease = [f for f in self._requested_filters(previous)
                         if f not in new_target]
                previous.pending.clear()
                self._unsubscribe_filters(lease)

            self._target = new_target
            if not self._connected:
                change = FilterChange(
                    request_id=self._next_request_id(),
                    generation=self._generation,
                    target=tuple(normalized),
                    added=tuple(sorted(new_target - self._effective)),
                    removed=tuple(sorted(self._effective - new_target)),
                    state=DEFERRED,
                    note="当前未连接，等待重连后核对目标组",
                )
                self._change = change
                return change

            change = self._begin_change(new_target)
            log.info(
                "发起订阅切换 #%d（代次 %d）：added=%s removed=%s",
                change.request_id, change.generation,
                list(change.added), list(change.removed),
            )
            return change

    # ------------------------------------------------------------ SUBACK
    def handle_suback(self, generation: int, mid: int,
                      reason_codes) -> FilterChange | None:
        """处理一个 SUBACK。

        ``generation`` 是收到该回执的连接代次，由调用方在回调时记录。
        只有同时满足「当前代次」「当前变更请求」「该 mid 仍未决」时才推进状态机；
        否则返回 ``None``（迟到/不属于当前请求的回执被忽略）。
        """
        codes = _as_codes(reason_codes)
        with self._lock:
            if generation != self._generation or not self._connected:
                log.debug(
                    "忽略非当前代次的 SUBACK：generation=%s current=%s mid=%s",
                    generation, self._generation, mid,
                )
                return None

            # 恢复旧组的补发订阅：只记录结果，不参与切换判定。
            if mid in self._refresh_pending:
                topic_filter = self._refresh_pending.pop(mid)
                if codes and all(not reason_is_failure(c) for c in codes):
                    self._broker_filters.add(topic_filter)
                else:
                    log.warning("恢复旧组订阅未获准: %s codes=%s",
                                topic_filter, [_reason_text(c) for c in codes])
                return None

            change = self._change
            if change is None or change.state != SUBSCRIBING:
                return None
            if change.generation != generation:
                return None
            filters = change.pending.get(mid)
            if filters is None:
                # 不属于当前变更请求（旧请求/未知 mid）
                log.debug("忽略不属于当前变更请求的 SUBACK mid=%s", mid)
                return None

            if len(codes) != len(filters):
                # 无法把回执逐个对应到过滤器：不冒进，按失败处理以免误切换。
                del change.pending[mid]
                for topic_filter in filters:
                    change.rejected[topic_filter] = (
                        f"SUBACK 返回 {len(codes)} 个结果，期望 {len(filters)} 个")
                self._settle(change)
                return change

            del change.pending[mid]
            for topic_filter, code in zip(filters, codes):
                if reason_is_failure(code):
                    change.rejected[topic_filter] = _reason_text(code)
                    log.warning("订阅被拒: %s (%s)", topic_filter,
                                _reason_text(code))
                else:
                    change.granted.append(topic_filter)
                    self._broker_filters.add(topic_filter)
            self._settle(change)
            return change

    # ------------------------------------------------------------ 内部：状态机
    def _begin_change(self, target: set[str]) -> FilterChange:
        added = tuple(sorted(target - self._effective))
        removed = tuple(sorted(self._effective - target))
        change = FilterChange(
            request_id=self._next_request_id(),
            generation=self._generation,
            target=tuple(sorted(target)),
            added=added,
            removed=removed,
            state=SUBSCRIBING if added else ACTIVATED,
        )
        self._change = change

        if not added:
            # 无需新增订阅：直接启用新组并撤销移除项。
            self._activate(change)
            return change

        for topic_filter in added:
            mid = self._send_subscribe(topic_filter)
            if mid is None:
                self._fail(change, f"订阅请求发送失败: {topic_filter}")
                return change
            change.pending[mid] = (topic_filter,)
        return change

    def _settle(self, change: FilterChange) -> None:
        if change.pending:
            return
        if change.rejected:
            change.state = REJECTED
            change.note = (
                "broker 拒绝新增订阅，放弃本次切换；旧组继续工作，"
                "已获准但未生效的订阅被撤销"
            )
            change.completed_ts = time.time()
            # 放弃切换：目标组回退到已生效组。
            self._target = set(self._effective)
            lease = [f for f in change.added if f not in self._effective]
            change.pending.clear()
            self._unsubscribe_filters(lease)
            log.error(
                "订阅切换 #%d 被拒（%s），回退到旧组 %s",
                change.request_id, sorted(change.rejected),
                sorted(self._effective),
            )
            return
        self._activate(change)

    def _activate(self, change: FilterChange) -> None:
        change.state = ACTIVATED
        change.completed_ts = time.time()
        change.pending.clear()
        # 先启用新组，再撤销已移除的过滤器。
        self._effective = set(change.target)
        removed = [f for f in change.removed if f not in self._effective]
        self._unsubscribe_filters(removed)
        # 已不属于目标组的补发订阅回执不再关心。
        self._refresh_pending = {
            mid: f for mid, f in self._refresh_pending.items()
            if f in self._target
        }
        change.note = "新增订阅全部确认，新组已生效"
        log.info(
            "订阅切换 #%d 生效：effective=%s removed=%s",
            change.request_id, sorted(self._effective), sorted(removed),
        )

    def _fail(self, change: FilterChange, note: str) -> None:
        change.state = FAILED
        change.note = note
        change.completed_ts = time.time()
        change.pending.clear()
        self._target = set(self._effective)
        lease = [f for f in change.added if f not in self._effective]
        self._unsubscribe_filters(lease)
        log.error("订阅切换 #%d 发送失败：%s", change.request_id, note)

    # ------------------------------------------------------------ 内部：适配器
    def _send_subscribe(self, topic_filter: str) -> int | None:
        try:
            result = self._subscribe(topic_filter, self._qos)
        except Exception:  # noqa: BLE001 - 适配器异常不应击穿状态机
            log.exception("subscribe 调用异常: %s", topic_filter)
            return None
        if not isinstance(result, (tuple, list)) or len(result) != 2:
            log.error("subscribe 返回值不合法: %r", result)
            return None
        rc, mid = result
        if mid is None or int(rc) != 0:
            log.error("subscribe 未成功: filter=%s rc=%s mid=%s",
                      topic_filter, rc, mid)
            return None
        return int(mid)

    def _unsubscribe_filters(self, filters: Iterable[str]) -> None:
        for topic_filter in sorted(set(filters)):
            try:
                self._unsubscribe(topic_filter)
            except Exception:  # noqa: BLE001
                log.exception("unsubscribe 调用异常: %s", topic_filter)
            self._broker_filters.discard(topic_filter)

    def _requested_filters(self, change: FilterChange) -> list[str]:
        requested = list(change.granted)
        for filters in change.pending.values():
            requested.extend(filters)
        return sorted(set(requested))

    def _next_request_id(self) -> int:
        self._request_seq += 1
        return self._request_seq

    @staticmethod
    def _normalize(filters: Iterable[str]) -> tuple[str, ...]:
        if isinstance(filters, str):
            filters = [filters]
        unique: list[str] = []
        seen: set[str] = set()
        for topic_filter in filters:
            validate_topic_filter(topic_filter)
            if topic_filter not in seen:
                seen.add(topic_filter)
                unique.append(topic_filter)
        return tuple(unique)
