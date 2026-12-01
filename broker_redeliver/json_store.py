"""基于 JSON 文件的回执存储适配器。

用于验证“响应丢失后原请求可重试查询”：即使服务进程（或测试中的第二个
服务实例）重新启动，只要回执文件在工作区内，就能凭 ``request_id`` 找回
关联回执；同一 request_id 的重复返投会被幂等短路，不会再次投递。

写入采用“临时文件 + os.replace”原子替换，避免读到半截 JSON。
"""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path

from .domain import RedeliveryReceipt


class JsonReceiptStore:
    """把全部回执保存在单个 JSON 文件中的 :class:`ReceiptRepository`。"""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self._lock = threading.RLock()
        self._receipts: dict[str, RedeliveryReceipt] = {}
        if self.path.exists():
            self._load()

    def _load(self) -> None:
        data = json.loads(self.path.read_text(encoding="utf-8"))
        for item in data.get("receipts", []):
            receipt = RedeliveryReceipt.from_dict(item)
            self._receipts[receipt.request_id] = receipt

    def save(self, receipt: RedeliveryReceipt) -> None:
        with self._lock:
            self._receipts[receipt.request_id] = receipt
            self._flush_locked()

    def get(self, request_id: str) -> RedeliveryReceipt | None:
        with self._lock:
            return self._receipts.get(request_id)

    def list(self) -> list[RedeliveryReceipt]:
        with self._lock:
            return sorted(self._receipts.values(), key=lambda r: r.created_at)

    def _flush_locked(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "version": 1,
            "receipts": [receipt.to_dict() for receipt in self._receipts.values()],
        }
        tmp_path = self.path.with_name(self.path.name + ".tmp")
        tmp_path.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        os.replace(tmp_path, self.path)

    def reload(self) -> None:
        """从磁盘重新加载（模拟另一个进程/实例看到的状态）。"""
        with self._lock:
            self._receipts.clear()
            if self.path.exists():
                self._load()
