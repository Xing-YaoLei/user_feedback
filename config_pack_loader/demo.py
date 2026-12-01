"""命令行演示：用题面的“缓存 + 共享大字典”场景核对两种结果。

运行::

    python3 -m config_pack_loader

演示三段：
1. 空间充足：给出可执行顺序与峰值，并真实执行到切换；
2. 空间不足且缓存被旧读者持有：规划阻塞，点名待释放引用，当前版本不变；
3. 释放读者引用后重新规划：得到新的可执行顺序并执行成功。
"""

from __future__ import annotations

from . import scenario as scen
from .planner import plan_upgrade
from .report import render_plan
from .store import execute_plan


def _run_case(title: str, capacity: int, holds=()) -> object:
    print("=" * 78)
    print(title)
    print("=" * 78)
    request = scen.build_request(capacity, holds)
    plan = plan_upgrade(request)
    print(render_plan(plan))
    print()
    return plan


def main() -> int:
    print("CODE-238 有限装载空间下替换配置资源包 —— 本地合成场景演示")
    print(
        f"场景：v1={scen.ACTIVE_V1} 引用共享大字典 {scen.SHARED_ID}"
        f"(size={scen.SHARED_SIZE})；"
        f"v2={scen.TARGET_V2} 引用共享块 + "
        f"{scen.TARGET_RULES}({scen.TARGET_RULES_SIZE}) + "
        f"{scen.TARGET_FEATURES}({scen.TARGET_FEATURES_SIZE})"
    )
    print(
        f"已加载缓存：{scen.CACHE_CATALOG}({scen.CACHE_CATALOG_SIZE}), "
        f"{scen.CACHE_PRICES}({scen.CACHE_PRICES_SIZE}), "
        f"{scen.CACHE_METRICS}({scen.CACHE_METRICS_SIZE})；"
        f"初始占用 {scen.LOADED_USAGE}"
    )
    print()

    # 结果一：空间充足。
    plan_ok = _run_case(
        "结果一：可清除缓存足以腾出空间 → 返回加载顺序与峰值",
        scen.CAPACITY_OK,
    )

    # 用真实存储适配器执行该顺序。
    client_ok = scen.build_client(scen.CAPACITY_OK)
    executed = execute_plan(plan_ok, client_ok.store)  # type: ignore[arg-type]
    client_ok.active_version = scen.TARGET_V2
    print(
        f"执行 {len(executed)} 步后：存储占用 {client_ok.store.usage}/"
        f"{scen.CAPACITY_OK}，驻留块 {sorted(client_ok.store.resident_ids())}"
    )
    print(f"启用版本已切换为 {client_ok.active_version}")
    print()

    # 结果二：容量更紧，且 metrics 缓存仍被旧读者持有 → 阻塞。
    blocked_client = scen.build_client(
        scen.CAPACITY_BLOCKED_PINNED, preload_reader=True
    )
    events_before_plan = len(blocked_client.store.events)  # 仅初始预载的 4 条
    plan_blocked = blocked_client.plan_upgrade(scen.TARGET_V2)
    events_after_plan = len(blocked_client.store.events)
    print("=" * 78)
    print("结果二：空间不足 + 旧版本读者仍持有缓存块 → 指出待释放引用，保持 v1")
    print("=" * 78)
    print(render_plan(plan_blocked))
    print()
    print(
        f"客户端当前启用版本仍为 {blocked_client.active_version}；"
        f"阻塞规划未执行任何操作（存储事件 {events_before_plan} -> "
        f"{events_after_plan}，均为构造时的初始预载记录），"
        f"占用={blocked_client.store.usage}"
    )
    print()

    # 释放该读者引用后重新规划并执行。
    released = blocked_client.release_reader(scen.PINNED_READER)
    print(f"读者 {scen.PINNED_READER} 已释放租约（持有块 {released.block_ids}）")
    plan_retry = blocked_client.upgrade(scen.TARGET_V2)
    print("-" * 78)
    print("释放后重新规划并执行：")
    print(render_plan(plan_retry))
    print()
    print(
        f"最终：启用版本={blocked_client.active_version}，"
        f"存储占用={blocked_client.store.usage}/{scen.CAPACITY_BLOCKED_PINNED}，"
        f"v2 所需块全部驻留="
        f"{all(blocked_client.store.has(b) for b in scen.canonical_versions()[scen.TARGET_V2].references())}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
