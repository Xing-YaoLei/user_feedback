"""驻留块存储适配器、计划执行器与配置客户端门面。

- :class:`BlockStore` 是一个内存版装载空间适配器：维护当前驻留的
  :class:`DictBlock` 与占用总量，每次 load/evict 都做容量校验并记录事件，
  让规划返回的顺序可以被**真正执行**并在测试中逐拍核对。
- :func:`execute_plan` 按 :class:`UpgradePlan` 的操作顺序调用存储；
  遇到 ``switch`` 时执行切换门禁（目标块必须全部驻留）。
- :class:`ConfigClient` 把块目录、版本目录、存储、读者注册表和当前启用
  版本组合成清晰的调用入口：``plan_upgrade`` 只规划，``upgrade`` 规划并
  在 READY 时执行、最后翻转启用版本；BLOCKED 时原样返回且当前版本不变。

真实接入时可以实现 :class:`BlockSource`（例如从包仓库/磁盘读取字典块），
其余规划与执行逻辑不变。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Mapping, Protocol

from .clock import Clock, SystemClock
from .errors import CapacityExceeded, PlanningError, SwitchGateError
from .identity import DictBlock
from .model import (
    ConfigVersion,
    OpKind,
    UpgradePlan,
    UpgradeRequest,
)
from .planner import plan_upgrade
from .readers import ReaderRegistry


class BlockSource(Protocol):
    """块来源适配器：按内容身份 id 取回字典块（真实实现可走网络/磁盘）。"""

    def get_block(self, block_id: str) -> DictBlock: ...


class CatalogSource:
    """基于内存块目录的 :class:`BlockSource`（测试与演示使用）。"""

    def __init__(self, blocks: Mapping[str, DictBlock]) -> None:
        self._blocks: dict[str, DictBlock] = dict(blocks)

    def get_block(self, block_id: str) -> DictBlock:
        try:
            return self._blocks[block_id]
        except KeyError:
            raise KeyError(f"块目录中不存在 block_id={block_id!r}") from None

    def __contains__(self, block_id: object) -> bool:
        return block_id in self._blocks


@dataclass(frozen=True, slots=True)
class StoreEvent:
    """一次存储变更事件，便于测试断言执行轨迹。"""

    kind: str  # "load" | "evict"
    block_id: str
    usage_after: int


class BlockStore:
    """带容量上限的驻留块集合（可执行计划的目标适配器）。"""

    def __init__(self, source: BlockSource, capacity: int) -> None:
        if isinstance(capacity, bool) or not isinstance(capacity, int):
            raise TypeError("capacity 必须是整数")
        if capacity < 0:
            raise ValueError(f"capacity 不能为负: {capacity}")
        self.source = source
        self.capacity = capacity
        self._resident: dict[str, DictBlock] = {}
        self.events: list[StoreEvent] = []

    @classmethod
    def with_catalog(
        cls,
        blocks: Mapping[str, DictBlock],
        capacity: int,
        loaded_blocks: tuple[str, ...] | list[str] | frozenset[str] = (),
    ) -> "BlockStore":
        """用块目录构造存储并预置“已经加载的块”。"""
        store = cls(CatalogSource(blocks), capacity)
        for bid in loaded_blocks:
            store.load(bid)
        return store

    @property
    def usage(self) -> int:
        """当前驻留块的计费大小之和。"""
        return sum(block.size for block in self._resident.values())

    def resident_ids(self) -> frozenset[str]:
        return frozenset(self._resident)

    def get(self, block_id: str) -> DictBlock:
        return self._resident[block_id]

    def has(self, block_id: str) -> bool:
        return block_id in self._resident

    def load(self, block_id: str) -> DictBlock:
        """装入一个块；已驻留时幂等返回。超过上限抛 :class:`CapacityExceeded`。"""
        existing = self._resident.get(block_id)
        if existing is not None:
            return existing
        block = self.source.get_block(block_id)
        new_usage = self.usage + block.size
        if new_usage > self.capacity:
            raise CapacityExceeded(
                f"加载 {block_id!r}（大小 {block.size}）后占用 {new_usage} "
                f"超过装载上限 {self.capacity}"
            )
        self._resident[block_id] = block
        self.events.append(StoreEvent("load", block_id, self.usage))
        return block

    def evict(self, block_id: str) -> DictBlock:
        """逐出一个驻留块；不存在时抛 ``KeyError``。"""
        try:
            block = self._resident.pop(block_id)
        except KeyError:
            raise KeyError(f"块 {block_id!r} 当前未驻留，无法逐出") from None
        self.events.append(StoreEvent("evict", block_id, self.usage))
        return block

    def usage_trace(self) -> list[int]:
        """返回每次变更后的占用序列（含事件，不含初始 0 状态）。"""
        return [event.usage_after for event in self.events]


def execute_plan(
    plan: UpgradePlan,
    store: BlockStore,
    *,
    on_event: Callable[[str, str, int], None] | None = None,
) -> tuple[object, ...]:
    """按顺序执行 READY 计划中的全部操作。

    - EVICT/LOAD 直接作用于 ``store``（存储自身做容量校验）；
    - SWITCH 执行切换门禁：``plan.target_block_ids`` 必须全部驻留，
      否则抛 :class:`SwitchGateError`，此时调用方不应翻转启用版本。
    - BLOCKED 计划拒绝执行（:class:`PlanningError`）。

    返回执行过的 :class:`~config_pack_loader.model.Operation` 元组。
    """
    if not plan.ok:
        raise PlanningError(
            "计划状态为 BLOCKED，没有可执行顺序；请先按 pending_releases 释放引用后重新规划"
        )

    executed = []
    for op in plan.operations:
        if op.kind is OpKind.EVICT:
            store.evict(op.block_id)
            if on_event is not None:
                on_event("evict", op.block_id or "", store.usage)
        elif op.kind is OpKind.LOAD:
            store.load(op.block_id)
            if on_event is not None:
                on_event("load", op.block_id or "", store.usage)
        elif op.kind is OpKind.SWITCH:
            missing = [bid for bid in plan.target_block_ids if not store.has(bid)]
            if missing:
                raise SwitchGateError(
                    f"切换门禁未通过：目标版本 {plan.target_version!r} "
                    f"仍缺块 {missing}，保持当前版本 {plan.active_version!r}"
                )
            if on_event is not None:
                on_event("switch", plan.target_version, store.usage)
        executed.append(op)
    return tuple(executed)


class ConfigClient:
    """配置客户端门面：持有目录、存储、读者注册表与当前启用版本。

    用法::

        client = ConfigClient(blocks, versions, capacity=300,
                              active_version="config-v1",
                              loaded_blocks=[...])
        plan = client.plan_upgrade("config-v2")   # 只规划
        result = client.upgrade("config-v2")     # 规划 + 执行 + 切换
    """

    def __init__(
        self,
        blocks: Mapping[str, DictBlock],
        versions: Mapping[str, ConfigVersion],
        *,
        capacity: int,
        active_version: str,
        loaded_blocks: tuple[str, ...] | list[str] | frozenset[str] = (),
        clock: Clock | None = None,
        store: BlockStore | None = None,
    ) -> None:
        if active_version not in versions:
            raise PlanningError(f"启用版本 {active_version!r} 不在 versions 中")
        self.blocks: dict[str, DictBlock] = dict(blocks)
        self.versions: dict[str, ConfigVersion] = dict(versions)
        self.capacity = capacity
        self.clock: Clock = clock or SystemClock()
        self.readers = ReaderRegistry(self.clock)
        self.store = store or BlockStore.with_catalog(
            self.blocks, capacity, tuple(loaded_blocks)
        )
        self.active_version = active_version

    # —— 读者引用（题面“旧版本读者持有”的入口）——
    def acquire_reader(
        self,
        reader_id: str,
        version_id: str | None = None,
        block_ids: tuple[str, ...] | list[str] | None = None,
        *,
        ttl: float | None = None,
        release_at: float | None = None,
    ):
        """登记一个旧版本读者租约。

        ``block_ids`` 缺省时默认持有该版本引用的全部去重块。
        """
        vid = version_id or self.active_version
        if vid not in self.versions:
            raise PlanningError(f"读者版本 {vid!r} 不存在")
        if block_ids is None:
            block_ids = self.versions[vid].references()
        return self.readers.acquire(
            reader_id, vid, tuple(block_ids), ttl=ttl, release_at=release_at
        )

    def release_reader(self, reader_id: str):
        return self.readers.release(reader_id)

    # —— 规划与升级 ——
    def build_request(self, target_version: str) -> UpgradeRequest:
        return UpgradeRequest(
            blocks=self.blocks,
            versions=self.versions,
            active_version=self.active_version,
            target_version=target_version,
            loaded_blocks=self.store.resident_ids(),
            capacity=self.capacity,
            holds=self.readers.snapshot_holds(),
        )

    def plan_upgrade(self, target_version: str) -> UpgradePlan:
        """基于当前存储与读者持有快照做纯规划。"""
        return plan_upgrade(self.build_request(target_version))

    def upgrade(self, target_version: str, *, execute: bool = True) -> UpgradePlan:
        """规划改版；READY 时执行顺序并把启用版本切到目标。

        BLOCKED 时不执行任何操作、不翻转 ``active_version``，直接返回
        带 ``pending_releases`` 的计划。``execute=False`` 等价于
        :meth:`plan_upgrade`。
        """
        plan = self.plan_upgrade(target_version)
        if not plan.ok or not execute:
            return plan
        execute_plan(plan, self.store)
        # 切换门禁已在 execute_plan 的 SWITCH 步通过。
        self.active_version = target_version
        return plan

    def is_serving(self, version_id: str) -> bool:
        """当前是否由指定版本提供服务（启用指针）。"""
        return self.active_version == version_id
