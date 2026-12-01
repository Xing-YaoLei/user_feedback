"""核心规划算法。

规划规则（与题面逐条对应）：

1. 配置版本引用内容身份字典块；两个版本引用同一个 block_id 时，它在
   驻留集合与峰值中只计一次（``shared_block_ids``）。
2. 目标版本所需但当前未加载的块必须全部 LOAD；切换（SWITCH）是顺序中
   的最后一步，执行器在切换门禁处再次核对目标块全部就绪。
3. 为腾出空间，只能逐出“目标版本不需要”的已加载块；其中仍被活动读者
   持有的块处于 pinned 状态，不能进入可立即执行的顺序。
4. 先逐出、后加载：逐出只会降低占用，加载单调上升，因此按该顺序模拟
   得到的全程峰值就是计划 :attr:`UpgradePlan.peak_usage`。
5. 若无持有候选的可回收空间不足以覆盖缺口，则返回 BLOCKED：不产生任何
   操作、当前版本保持不变，并给出足以补齐缺口的、需要释放的读者引用
   （:class:`PendingRelease`）。调用方释放后重新规划即可得到可执行顺序。

选择策略是确定性的“按块大小降序、id 升序的贪心最少块数”：结果可重复，
且所选逐出集合的回收总量一定满足容量约束（由逐步模拟再次验证）。
"""

from __future__ import annotations

from .errors import PlanningError
from .model import (
    BlockHold,
    Operation,
    OpKind,
    PendingRelease,
    PlanStatus,
    UpgradePlan,
    UpgradeRequest,
)


def _validate(request: UpgradeRequest) -> None:
    blocks = request.blocks
    versions = request.versions

    if request.active_version not in versions:
        raise PlanningError(
            f"启用版本 {request.active_version!r} 不在 versions 输入中"
        )
    if request.target_version not in versions:
        raise PlanningError(
            f"目标版本 {request.target_version!r} 不在 versions 输入中"
        )

    for version_id, version in versions.items():
        for bid in version.references():
            if bid not in blocks:
                raise PlanningError(
                    f"版本 {version_id!r} 引用了块目录中不存在的块 {bid!r}"
                )

    loaded = tuple(dict.fromkeys(request.loaded_blocks))
    loaded_set = set(loaded)
    for bid in loaded:
        if bid not in blocks:
            raise PlanningError(f"已加载块 {bid!r} 不在块大小目录中")

    # 启用版本正在持续服务，其引用块必须全部驻留（否则输入状态不自洽）。
    active_missing = [
        bid for bid in versions[request.active_version].references()
        if bid not in loaded_set
    ]
    if active_missing:
        raise PlanningError(
            f"启用版本 {request.active_version!r} 的块未全部加载: "
            f"{active_missing}；当前配置无法继续服务，请先恢复这些块"
        )

    initial_usage = sum(blocks[bid].size for bid in loaded)
    if initial_usage > request.capacity:
        raise PlanningError(
            f"当前已加载块占用 {initial_usage} 已超过装载上限 "
            f"{request.capacity}；输入状态不满足容量不变量，请先清理或调大上限"
        )

    for hold in request.holds:
        if hold.block_id not in blocks:
            raise PlanningError(
                f"读者引用指向块目录中不存在的块 {hold.block_id!r}"
            )


def _sort_candidates(block_ids, blocks) -> list[str]:
    """确定性候选排序：大小降序，平手按 block_id 升序。"""
    return sorted(block_ids, key=lambda bid: (-blocks[bid].size, bid))


def plan_upgrade(request: UpgradeRequest) -> UpgradePlan:
    """根据 :class:`UpgradeRequest` 计算升级计划。

    返回的计划要么 ``status=READY`` 且 ``operations`` 可交给
    :func:`config_pack_loader.store.execute_plan` 执行；要么
    ``status=BLOCKED`` 且 ``pending_releases`` 指明需要释放的读者引用。
    本函数是纯计算，不修改任何外部状态。
    """
    _validate(request)

    blocks = request.blocks
    active_version = request.active_version
    target_version = request.target_version
    capacity = request.capacity

    active_refs = tuple(versions_refs(request, active_version))
    target_refs = tuple(versions_refs(request, target_version))
    active_set = set(active_refs)
    target_set = set(target_refs)

    loaded_ids = tuple(dict.fromkeys(request.loaded_blocks))
    loaded_set = set(loaded_ids)
    initial_usage = sum(blocks[bid].size for bid in loaded_ids)

    # 新旧共享块：按目标声明顺序列出，大小只计一次。
    shared_ids = tuple(bid for bid in target_refs if bid in active_set)
    shared_size = sum(blocks[bid].size for bid in shared_ids)
    target_required_size = sum(blocks[bid].size for bid in target_refs)

    already_current = active_version == target_version
    missing_load_ids = (
        () if already_current else tuple(bid for bid in target_refs if bid not in loaded_set)
    )
    load_bytes = sum(blocks[bid].size for bid in missing_load_ids)

    # 要让“先逐出、后加载”后的终态不超过上限，至少需要回收 R。
    required_reclaim = max(0, initial_usage + load_bytes - capacity)

    # 读者持有索引：只关心当前驻留块上的活动引用。
    pinned: dict[str, list[BlockHold]] = {}
    for hold in request.holds:
        if hold.block_id in loaded_set:
            pinned.setdefault(hold.block_id, []).append(hold)
    for holds in pinned.values():
        holds.sort(key=lambda h: (h.reader_id, h.version_id or "", h.block_id))

    # 可逐出候选 = 已加载且目标不需要（缓存 / 被取代的旧块）。
    candidate_ids = [bid for bid in loaded_ids if bid not in target_set]
    pool = _sort_candidates(candidate_ids, blocks)
    unpinned = [bid for bid in pool if bid not in pinned]
    pinned_candidates = [bid for bid in pool if bid in pinned]

    # —— 第一阶段：只在无持有候选中做确定性贪心选择 ——
    victims: list[str] = []
    reclaimed = 0
    for bid in unpinned:
        if reclaimed >= required_reclaim:
            break
        victims.append(bid)
        reclaimed += blocks[bid].size

    immediately_reclaimable = sum(blocks[bid].size for bid in unpinned)

    # —— 第二阶段：无持有空间不够 → 找出需要释放的读者引用 ——
    if reclaimed < required_reclaim:
        shortfall = required_reclaim - immediately_reclaimable
        pending_block_ids: list[str] = []
        pending_reclaim = 0
        for bid in pinned_candidates:  # 已按大小降序
            if pending_reclaim >= shortfall:
                break
            pending_block_ids.append(bid)
            pending_reclaim += blocks[bid].size

        pending_releases = tuple(
            PendingRelease(
                block_id=bid,
                block_size=blocks[bid].size,
                reader_id=hold.reader_id,
                version_id=hold.version_id,
                reclaimable_size=blocks[bid].size,
                reason=(
                    f"读者 {hold.reader_id!r}（版本 "
                    f"{hold.version_id or '未知'}）仍持有块 {bid!r}；"
                    f"释放该引用后块才可逐出并回收 {blocks[bid].size} 空间"
                ),
            )
            for bid in pending_block_ids
            for hold in pinned[bid]
        )

        if pending_releases:
            readers = sorted({p.reader_id for p in pending_releases})
            reason = (
                f"装载空间不足：至少还需回收 {shortfall} 个单位，"
                f"但无持有候选最多只能回收 {immediately_reclaimable}；"
                f"请先释放读者 {readers} 对相关块的引用"
                f"（见 pending_releases），当前版本 {active_version!r} 继续服务并保持启用。"
            )
        else:
            reason = (
                f"装载空间不足：目标块全部就绪后至少需要 "
                f"{initial_usage + load_bytes} 个单位，超过上限 {capacity}；"
                f"即使逐出全部可清除缓存（{immediately_reclaimable}）仍缺 "
                f"{shortfall} 个单位，且没有可释放的读者引用。"
                f"请调大装载上限或精简目标版本；当前版本 {active_version!r} 保持启用。"
            )

        return UpgradePlan(
            status=PlanStatus.BLOCKED,
            active_version=active_version,
            target_version=target_version,
            capacity=capacity,
            target_block_ids=target_refs,
            shared_block_ids=shared_ids,
            shared_size=shared_size,
            load_block_ids=missing_load_ids,
            evict_block_ids=(),
            operations=(),
            initial_usage=initial_usage,
            peak_usage=initial_usage,
            final_usage=None,
            required_reclaim=required_reclaim,
            immediately_reclaimable=immediately_reclaimable,
            shortfall=shortfall,
            pending_releases=pending_releases,
            reason=reason,
            target_required_size=target_required_size,
            already_current=already_current,
        )

    # —— 可行：构造“逐出 → 加载 → 切换”的可执行顺序并模拟峰值 ——
    operations: list[Operation] = []
    usage = initial_usage
    peak = initial_usage
    seq = 0

    def add_op(kind: OpKind, block_id: str | None, size: int) -> None:
        nonlocal seq, usage, peak
        seq += 1
        usage_before = usage
        if kind is OpKind.EVICT:
            usage -= size
        elif kind is OpKind.LOAD:
            usage += size
        # SWITCH 不改变驻留占用
        peak = max(peak, usage)
        operations.append(
            Operation(
                seq=seq,
                kind=kind,
                block_id=block_id,
                size=size,
                usage_before=usage_before,
                usage_after=usage,
                peak_after=peak,
            )
        )

    for bid in victims:
        add_op(OpKind.EVICT, bid, blocks[bid].size)
    for bid in missing_load_ids:
        add_op(OpKind.LOAD, bid, blocks[bid].size)
    if not already_current:
        add_op(OpKind.SWITCH, None, 0)

    final_usage = usage

    # 防御性自检：模拟结果必须始终满足容量，且终态包含全部目标块。
    if peak > capacity:  # pragma: no cover - 由算术不变量保证
        raise PlanningError(f"规划内部错误：模拟峰值 {peak} 超过上限 {capacity}")
    final_resident = set(loaded_set)
    final_resident.difference_update(victims)
    final_resident.update(missing_load_ids)
    missing_at_end = [bid for bid in target_refs if bid not in final_resident]
    if missing_at_end:  # pragma: no cover - 由构造保证
        raise PlanningError(f"规划内部错误：切换前仍缺目标块 {missing_at_end}")

    if already_current:
        reason = (
            f"目标版本 {target_version!r} 即当前启用版本，无需加载或切换；"
            f"当前占用 {peak}/{capacity}。"
        )
    else:
        reason = (
            f"可行顺序：逐出 {len(victims)} 个块回收 "
            f"{sum(blocks[b].size for b in victims)} 单位，"
            f"加载 {len(missing_load_ids)} 个目标块共 {load_bytes} 单位，"
            f"峰值 {peak}/{capacity}；目标块全部就绪后切换到 {target_version!r}。"
        )

    return UpgradePlan(
        status=PlanStatus.READY,
        active_version=active_version,
        target_version=target_version,
        capacity=capacity,
        target_block_ids=target_refs,
        shared_block_ids=shared_ids,
        shared_size=shared_size,
        load_block_ids=tuple(missing_load_ids),
        evict_block_ids=tuple(victims),
        operations=tuple(operations),
        initial_usage=initial_usage,
        peak_usage=peak,
        final_usage=final_usage,
        required_reclaim=required_reclaim,
        immediately_reclaimable=immediately_reclaimable,
        shortfall=0,
        pending_releases=(),
        reason=reason,
        target_required_size=target_required_size,
        already_current=already_current,
    )


def versions_refs(request: UpgradeRequest, version_id: str) -> tuple[str, ...]:
    """取某版本去重后的引用顺序。"""
    return request.versions[version_id].references()
