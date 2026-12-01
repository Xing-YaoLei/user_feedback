"""题面指定的标准合成场景：几块可清除缓存 + 一块新旧共享的大字典。

该工厂同时被演示入口 ``python3 -m config_pack_loader`` 和
``tests/`` 下的断言使用，保证“演示数据 = 测试数据”，所有数据都是
工作区内的本地合成数据，不访问网络。

数字（计费单位一致，可理解为 MiB 或任意权重）:

- ``blk:shared-core`` 大小 120：v1 与 v2 共同引用的大字典（内容含
  96 个键，用于体现“大字典”和内容身份）；
- 三块可清除缓存 ``cache:catalog``(40) / ``cache:prices``(40) /
  ``cache:metrics``(24)，均已加载且不被任何版本引用；
- 目标版本新增 ``blk:target-rules``(70) 与 ``blk:target-features``(50)。

初始驻留合计 224。两套验收容量：

- ``CAPACITY_OK=300``：逐出 catalog+prices（80）即可覆盖 R=44，
  顺序峰值 264；
- ``CAPACITY_BLOCKED=250`` 且旧读者持有 metrics(24)：无持有缓存只能
  回收 80，R=94，缺口 14，规划阻塞并点名该读者引用；释放后三块缓存
  全逐出，峰值 240，升级成功。
"""

from __future__ import annotations

from dataclasses import dataclass

from .identity import DictBlock
from .model import BlockHold, ConfigVersion, UpgradeRequest
from .store import ConfigClient

SHARED_ID = "blk:shared-core"
CACHE_CATALOG = "cache:catalog"
CACHE_PRICES = "cache:prices"
CACHE_METRICS = "cache:metrics"
TARGET_RULES = "blk:target-rules"
TARGET_FEATURES = "blk:target-features"

ACTIVE_V1 = "config-v1"
TARGET_V2 = "config-v2"

SHARED_SIZE = 120
CACHE_CATALOG_SIZE = 40
CACHE_PRICES_SIZE = 40
CACHE_METRICS_SIZE = 24
TARGET_RULES_SIZE = 70
TARGET_FEATURES_SIZE = 50

LOADED_BLOCKS: tuple[str, ...] = (
    SHARED_ID,
    CACHE_PRICES,
    CACHE_CATALOG,
    CACHE_METRICS,
)
LOADED_USAGE = (
    SHARED_SIZE
    + CACHE_PRICES_SIZE
    + CACHE_CATALOG_SIZE
    + CACHE_METRICS_SIZE
)  # 224
TARGET_LOAD_BYTES = TARGET_RULES_SIZE + TARGET_FEATURES_SIZE  # 120

CAPACITY_OK = 300
CAPACITY_BLOCKED_PINNED = 250
CAPACITY_IMPOSSIBLE = 230

PINNED_READER = "reader-old-9"
PINNED_READER_VERSION = ACTIVE_V1
PINNED_CACHE = CACHE_METRICS


def _shared_payload() -> dict:
    # 一块真实的“大字典”：96 个键，嵌套结构，内容决定身份。
    return {
        "kind": "shared-config-dictionary",
        "generation": "shared-between-v1-and-v2",
        "entries": {
            f"shared-key-{i:03d}": {
                "weight": i,
                "tags": [f"t{i % 7}"],
            }
            for i in range(96)
        },
    }


def canonical_blocks() -> dict[str, DictBlock]:
    """返回标准场景的块目录（含真实字典负载与题面给定大小）。"""
    return {
        SHARED_ID: DictBlock.from_content(
            _shared_payload(),
            block_id=SHARED_ID,
            size=SHARED_SIZE,
        ),
        CACHE_CATALOG: DictBlock(
            block_id=CACHE_CATALOG,
            size=CACHE_CATALOG_SIZE,
            payload={"catalog": {f"sku-{i}": i for i in range(24)}},
        ),
        CACHE_PRICES: DictBlock(
            block_id=CACHE_PRICES,
            size=CACHE_PRICES_SIZE,
            payload={"prices": {f"sku-{i}": 100 + i for i in range(24)}},
        ),
        CACHE_METRICS: DictBlock(
            block_id=CACHE_METRICS,
            size=CACHE_METRICS_SIZE,
            payload={"metrics": {"qps": 1234, "latency_p99": 42}},
        ),
        TARGET_RULES: DictBlock(
            block_id=TARGET_RULES,
            size=TARGET_RULES_SIZE,
            payload={"rules": [{"id": f"rule-{i}", "enabled": True} for i in range(40)]},
        ),
        TARGET_FEATURES: DictBlock(
            block_id=TARGET_FEATURES,
            size=TARGET_FEATURES_SIZE,
            payload={"features": {f"feature-{i}": i % 2 == 0 for i in range(32)}},
        ),
    }


def canonical_versions() -> dict[str, ConfigVersion]:
    """v1 只引用共享大字典；v2 引用共享块 + 两个新字典块。"""
    return {
        ACTIVE_V1: ConfigVersion(ACTIVE_V1, (SHARED_ID,)),
        TARGET_V2: ConfigVersion(
            TARGET_V2,
            (SHARED_ID, TARGET_RULES, TARGET_FEATURES),
        ),
    }


def pinned_holds() -> tuple[BlockHold, ...]:
    """阻塞场景的读者持有：旧读者 reader-old-9 仍持有 metrics 缓存块。"""
    return (
        BlockHold(
            block_id=PINNED_CACHE,
            reader_id=PINNED_READER,
            version_id=PINNED_READER_VERSION,
        ),
    )


def build_request(
    capacity: int,
    holds: tuple[BlockHold, ...] | list[BlockHold] = (),
    *,
    active_version: str = ACTIVE_V1,
    target_version: str = TARGET_V2,
) -> UpgradeRequest:
    """构造标准场景的 :class:`UpgradeRequest`。"""
    return UpgradeRequest(
        blocks=canonical_blocks(),
        versions=canonical_versions(),
        active_version=active_version,
        target_version=target_version,
        loaded_blocks=LOADED_BLOCKS,
        capacity=capacity,
        holds=tuple(holds),
    )


def build_client(
    capacity: int,
    *,
    clock=None,
    preload_reader: bool = False,
) -> ConfigClient:
    """构造绑定标准场景的 :class:`ConfigClient`。

    ``preload_reader=True`` 时登记 ``PINNED_READER`` 对 metrics 缓存的
    旧版本读者租约（用于阻塞弧线）。
    """
    client = ConfigClient(
        blocks=canonical_blocks(),
        versions=canonical_versions(),
        capacity=capacity,
        active_version=ACTIVE_V1,
        loaded_blocks=LOADED_BLOCKS,
        clock=clock,
    )
    if preload_reader:
        client.acquire_reader(
            PINNED_READER,
            version_id=ACTIVE_V1,
            block_ids=(PINNED_CACHE,),
        )
    return client
