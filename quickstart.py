#!/usr/bin/env python3
"""README“快速使用”对应的可运行脚本：用最小合成数据走通两种结果。

运行（在项目根目录）::

    python3 -B quickstart.py

只依赖标准库与本目录下的 ``config_pack_loader`` 包；所有数据均为本地
合成的字典块，不访问网络。
"""

from __future__ import annotations

from config_pack_loader import (
    BlockHold,
    BlockStore,
    ConfigClient,
    ConfigVersion,
    DictBlock,
    FakeClock,
    UpgradeRequest,
    execute_plan,
    plan_upgrade,
    render_plan,
)


def build_blocks() -> dict[str, DictBlock]:
    return {
        "blk:shared": DictBlock.from_content(
            {
                "name": "shared-big-dictionary",
                "entries": {f"k{i}": {"v": i} for i in range(96)},
            },
            block_id="blk:shared",
            size=120,  # 题面输入的块大小（一致的计费单位）
        ),
        "cache:catalog": DictBlock("cache:catalog", 40, {"catalog": {"sku-1": "x"}}),
        "cache:prices": DictBlock("cache:prices", 40, {"prices": {"sku-1": 100}}),
        "cache:metrics": DictBlock("cache:metrics", 24, {"metrics": {"qps": 1234}}),
        "blk:rules": DictBlock("blk:rules", 70, {"rules": [{"id": "r1"}]}),
        "blk:features": DictBlock("blk:features", 50, {"features": {"f1": True}}),
    }


def build_versions() -> dict[str, ConfigVersion]:
    return {
        "config-v1": ConfigVersion("config-v1", ("blk:shared",)),
        "config-v2": ConfigVersion(
            "config-v2", ("blk:shared", "blk:rules", "blk:features")
        ),
    }


LOADED = ("blk:shared", "cache:catalog", "cache:prices", "cache:metrics")


def main() -> int:
    blocks = build_blocks()
    versions = build_versions()

    # —— 结果一：上限 300，缓存可清除，得到顺序与峰值并真实执行 ——
    print("### 结果一：空间充足")
    ready = plan_upgrade(
        UpgradeRequest(
            blocks=blocks,
            versions=versions,
            active_version="config-v1",
            target_version="config-v2",
            loaded_blocks=LOADED,
            capacity=300,
        )
    )
    print(render_plan(ready))
    store = BlockStore.with_catalog(blocks, 300, LOADED)
    execute_plan(ready, store)
    print(f"执行完成：store.usage={store.usage}/300\n")

    # —— 结果二：上限 250，metrics 缓存被旧读者持有 -> 阻塞并点名引用 ——
    print("### 结果二：空间不足且旧读者持有块")
    client = ConfigClient(
        blocks,
        versions,
        capacity=250,
        active_version="config-v1",
        loaded_blocks=LOADED,
        clock=FakeClock(start=1000.0),
    )
    client.acquire_reader(
        "reader-old-9",
        version_id="config-v1",
        block_ids=("cache:metrics",),
        ttl=30,
    )
    blocked = client.upgrade("config-v2")
    print(render_plan(blocked))
    print(f"当前启用版本保持：{client.active_version}\n")

    # —— 释放引用（这里显式释放；也可以推进 FakeClock 让 TTL 到期）——
    client.release_reader("reader-old-9")
    recovered = client.upgrade("config-v2")
    print("### 释放后重新规划并执行")
    print(render_plan(recovered))
    print(f"最终启用版本：{client.active_version}；"
          f"存储占用：{client.store.usage}/250")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
