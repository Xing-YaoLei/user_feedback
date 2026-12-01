"""存储适配器。

:class:`TopicStore` 是日志、快照、订阅状态三者的存储协议。默认提供
:class:`MemoryTopicStore`（进程内）和 :class:`FileTopicStore`（目录内的
JSON/JSONL 文件，进程重启后可重新打开）。键和值必须是 JSON 可序列化的
基本类型。
"""

from __future__ import annotations

import json
import os
import tempfile
from typing import Any, List, Optional, Protocol, Sequence, runtime_checkable

from .errors import PersistenceError
from .models import Record, Snapshot
from .subscription import SubscriptionState


@runtime_checkable
class TopicStore(Protocol):
    """压缩主题依赖的存储接口。"""

    # ---- 高水位（单调递增，即使日志被整体压缩也不复用序号）----
    def load_high_water(self) -> int: ...
    def save_high_water(self, sequence: int) -> None: ...

    # ---- 日志 ----
    def append_record(self, record: Record) -> None: ...
    def read_records(self, after_sequence: int = 0) -> List[Record]: ...
    def read_all_records(self) -> List[Record]: ...
    def replace_records(self, records: Sequence[Record]) -> None: ...

    # ---- 快照 ----
    def save_snapshot(self, snapshot: Snapshot) -> None: ...
    def load_snapshot(self, snapshot_id: str) -> Optional[Snapshot]: ...
    def list_snapshots(self) -> List[Snapshot]: ...

    # ---- 订阅状态 ----
    def save_subscription(self, state: SubscriptionState) -> None: ...
    def load_subscription(self, subscription_id: str) -> Optional[SubscriptionState]: ...
    def list_subscriptions(self) -> List[SubscriptionState]: ...
    def delete_subscription(self, subscription_id: str) -> None: ...


class MemoryTopicStore:
    """进程内存储，测试和轻量使用的默认实现。"""

    def __init__(self) -> None:
        self._records: List[Record] = []
        self._snapshots: dict[str, Snapshot] = {}
        self._subscriptions: dict[str, SubscriptionState] = {}
        self._high_water = 0

    def load_high_water(self) -> int:
        return self._high_water

    def save_high_water(self, sequence: int) -> None:
        self._high_water = int(sequence)

    def append_record(self, record: Record) -> None:
        self._records.append(record)

    def read_records(self, after_sequence: int = 0) -> List[Record]:
        return [r for r in self._records if r.sequence > after_sequence]

    def read_all_records(self) -> List[Record]:
        return list(self._records)

    def replace_records(self, records: Sequence[Record]) -> None:
        self._records = list(records)

    def save_snapshot(self, snapshot: Snapshot) -> None:
        self._snapshots[snapshot.snapshot_id] = snapshot

    def load_snapshot(self, snapshot_id: str) -> Optional[Snapshot]:
        return self._snapshots.get(snapshot_id)

    def list_snapshots(self) -> List[Snapshot]:
        return list(self._snapshots.values())

    def save_subscription(self, state: SubscriptionState) -> None:
        self._subscriptions[state.subscription_id] = state

    def load_subscription(self, subscription_id: str) -> Optional[SubscriptionState]:
        return self._subscriptions.get(subscription_id)

    def list_subscriptions(self) -> List[SubscriptionState]:
        return list(self._subscriptions.values())

    def delete_subscription(self, subscription_id: str) -> None:
        self._subscriptions.pop(subscription_id, None)


def _record_to_dict(record: Record) -> dict[str, Any]:
    return {
        "sequence": record.sequence,
        "key": record.key,
        "value": None if record.tombstone else record.value,
        "tombstone": record.tombstone,
    }


def _record_from_dict(data: dict[str, Any]) -> Record:
    return Record(
        sequence=int(data["sequence"]),
        key=str(data["key"]),
        value=None if data.get("tombstone") else data.get("value"),
        tombstone=bool(data.get("tombstone", False)),
    )


class FileTopicStore:
    """目录型存储，布局如下::

        directory/
          log.jsonl           # 保留下来的日志记录，每行一条 JSON
          snapshots/<id>.json # 每个快照一个文件
          subscriptions/<id>.json

    所有写入都先写临时文件再原子替换，避免半写文件。
    """

    LOG_NAME = "log.jsonl"
    HIGH_WATER_NAME = "high_water.json"
    SNAPSHOT_DIR = "snapshots"
    SUBSCRIPTION_DIR = "subscriptions"

    def __init__(self, directory: str) -> None:
        self.directory = os.path.abspath(directory)
        self._log_path = os.path.join(self.directory, self.LOG_NAME)
        self._high_water_path = os.path.join(self.directory, self.HIGH_WATER_NAME)
        self._snapshot_dir = os.path.join(self.directory, self.SNAPSHOT_DIR)
        self._subscription_dir = os.path.join(self.directory, self.SUBSCRIPTION_DIR)
        try:
            os.makedirs(self._snapshot_dir, exist_ok=True)
            os.makedirs(self._subscription_dir, exist_ok=True)
        except OSError as exc:  # pragma: no cover - 取决于宿主文件系统
            raise PersistenceError(f"无法初始化存储目录 {self.directory}: {exc}") from exc

    # ---- 高水位 ----
    def load_high_water(self) -> int:
        if not os.path.exists(self._high_water_path):
            return 0
        data = self._read_json(self._high_water_path)
        try:
            return int(data["high_water"])
        except (KeyError, TypeError, ValueError) as exc:
            raise PersistenceError(f"高水位文件损坏: {exc}") from exc

    def save_high_water(self, sequence: int) -> None:
        self._atomic_write_text(
            self._high_water_path,
            json.dumps({"high_water": int(sequence)}, ensure_ascii=False),
        )

    # ---- 内部工具 ----
    def _atomic_write_text(self, path: str, text: str) -> None:
        directory = os.path.dirname(path) or "."
        try:
            fd, tmp_path = tempfile.mkstemp(prefix=".tmp-", dir=directory)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    handle.write(text)
                os.replace(tmp_path, path)
            except BaseException:
                if os.path.exists(tmp_path):
                    os.unlink(tmp_path)
                raise
        except OSError as exc:
            raise PersistenceError(f"写入 {path} 失败: {exc}") from exc

    def _read_json(self, path: str) -> dict[str, Any]:
        try:
            with open(path, "r", encoding="utf-8") as handle:
                return json.load(handle)
        except (OSError, json.JSONDecodeError) as exc:
            raise PersistenceError(f"读取 {path} 失败: {exc}") from exc

    def _snapshot_path(self, snapshot_id: str) -> str:
        return os.path.join(self._snapshot_dir, f"{snapshot_id}.json")

    def _subscription_path(self, subscription_id: str) -> str:
        return os.path.join(self._subscription_dir, f"{subscription_id}.json")

    # ---- 日志 ----
    def append_record(self, record: Record) -> None:
        try:
            with open(self._log_path, "a", encoding="utf-8") as handle:
                handle.write(json.dumps(_record_to_dict(record), ensure_ascii=False))
                handle.write("\n")
        except OSError as exc:
            raise PersistenceError(f"追加日志失败: {exc}") from exc

    def _read_log_lines(self) -> List[Record]:
        if not os.path.exists(self._log_path):
            return []
        records: List[Record] = []
        try:
            with open(self._log_path, "r", encoding="utf-8") as handle:
                for line_number, line in enumerate(handle, start=1):
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        records.append(_record_from_dict(json.loads(line)))
                    except (json.JSONDecodeError, KeyError, ValueError) as exc:
                        raise PersistenceError(
                            f"日志第 {line_number} 行损坏: {exc}"
                        ) from exc
        except OSError as exc:
            raise PersistenceError(f"读取日志失败: {exc}") from exc
        return records

    def read_records(self, after_sequence: int = 0) -> List[Record]:
        return [r for r in self._read_log_lines() if r.sequence > after_sequence]

    def read_all_records(self) -> List[Record]:
        return self._read_log_lines()

    def replace_records(self, records: Sequence[Record]) -> None:
        lines = [
            json.dumps(_record_to_dict(record), ensure_ascii=False) for record in records
        ]
        self._atomic_write_text(self._log_path, "\n".join(lines) + ("\n" if lines else ""))

    # ---- 快照 ----
    def save_snapshot(self, snapshot: Snapshot) -> None:
        payload = {
            "snapshot_id": snapshot.snapshot_id,
            "high_water": snapshot.high_water,
            "items": [[key, value] for key, value in snapshot.items],
        }
        self._atomic_write_text(
            self._snapshot_path(snapshot.snapshot_id),
            json.dumps(payload, ensure_ascii=False, indent=2),
        )

    def load_snapshot(self, snapshot_id: str) -> Optional[Snapshot]:
        path = self._snapshot_path(snapshot_id)
        if not os.path.exists(path):
            return None
        data = self._read_json(path)
        try:
            return Snapshot(
                snapshot_id=str(data["snapshot_id"]),
                high_water=int(data["high_water"]),
                items=tuple(
                    (str(key), value) for key, value in data.get("items", [])
                ),
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise PersistenceError(f"快照文件 {path} 损坏: {exc}") from exc

    def list_snapshots(self) -> List[Snapshot]:
        if not os.path.isdir(self._snapshot_dir):
            return []
        snapshots: List[Snapshot] = []
        for name in sorted(os.listdir(self._snapshot_dir)):
            if name.endswith(".json"):
                loaded = self.load_snapshot(name[: -len(".json")])
                if loaded is not None:
                    snapshots.append(loaded)
        return snapshots

    # ---- 订阅 ----
    def save_subscription(self, state: SubscriptionState) -> None:
        self._atomic_write_text(
            self._subscription_path(state.subscription_id),
            json.dumps(state.to_dict(), ensure_ascii=False, indent=2),
        )

    def load_subscription(self, subscription_id: str) -> Optional[SubscriptionState]:
        path = self._subscription_path(subscription_id)
        if not os.path.exists(path):
            return None
        data = self._read_json(path)
        try:
            return SubscriptionState.from_dict(data)
        except (KeyError, TypeError, ValueError) as exc:
            raise PersistenceError(f"订阅文件 {path} 损坏: {exc}") from exc

    def list_subscriptions(self) -> List[SubscriptionState]:
        if not os.path.isdir(self._subscription_dir):
            return []
        states: List[SubscriptionState] = []
        for name in sorted(os.listdir(self._subscription_dir)):
            if name.endswith(".json"):
                loaded = self.load_subscription(name[: -len(".json")])
                if loaded is not None:
                    states.append(loaded)
        return states

    def delete_subscription(self, subscription_id: str) -> None:
        path = self._subscription_path(subscription_id)
        try:
            if os.path.exists(path):
                os.unlink(path)
        except OSError as exc:  # pragma: no cover - 取决于宿主文件系统
            raise PersistenceError(f"删除订阅文件失败: {exc}") from exc
