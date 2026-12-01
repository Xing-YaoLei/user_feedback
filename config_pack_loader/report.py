"""把 :class:`UpgradePlan` 渲染成可读的中文文本（CLI / 日志 / README 示例）。"""

from __future__ import annotations

from .model import OpKind, UpgradePlan

_KIND_LABEL = {
    OpKind.EVICT: "逐出",
    OpKind.LOAD: "加载",
    OpKind.SWITCH: "切换",
}


def render_plan(plan: UpgradePlan) -> str:
    lines: list[str] = []
    if plan.ok:
        lines.append(
            f"[可行] {plan.active_version} -> {plan.target_version} | "
            f"峰值 {plan.peak_usage}/{plan.capacity}（初始 {plan.initial_usage}，"
            f"终态 {plan.final_usage}）"
        )
        if plan.shared_block_ids:
            lines.append(
                f"  新旧共享块（只计一次，合计 {plan.shared_size}）: "
                f"{', '.join(plan.shared_block_ids)}"
            )
        lines.append(f"  需要回收空间 R={plan.required_reclaim}，"
                     f"逐出 {len(plan.evict_block_ids)} 块: "
                     f"{', '.join(plan.evict_block_ids) or '（无）'}")
        lines.append(f"  待加载 {len(plan.load_block_ids)} 块: "
                     f"{', '.join(plan.load_block_ids) or '（无）'}")
        lines.append("  执行顺序:")
        for op in plan.operations:
            label = _KIND_LABEL[op.kind]
            target = op.block_id or plan.target_version
            lines.append(
                f"    #{op.seq:<2d} {label} {target:<22s} "
                f"size={op.size:<4d} 占用 {op.usage_before}->{op.usage_after} "
                f"峰值累计 {op.peak_after}"
            )
        lines.append(f"  说明: {plan.reason}")
    else:
        lines.append(
            f"[阻塞] {plan.active_version} -> {plan.target_version} | "
            f"上限 {plan.capacity}，当前占用 {plan.initial_usage}，"
            f"缺口 shortfall={plan.shortfall}"
        )
        lines.append(f"  需要回收 R={plan.required_reclaim}；"
                     f"无持有候选可回收 {plan.immediately_reclaimable}")
        if plan.pending_releases:
            lines.append("  待释放的读者引用（释放后重新规划）:")
            for pr in plan.pending_releases:
                lines.append(
                    f"    - reader={pr.reader_id} version={pr.version_id or '?'} "
                    f"block={pr.block_id} size={pr.block_size} "
                    f"释放可回收={pr.reclaimable_size}"
                )
        else:
            lines.append("  没有可释放的读者引用：只能调大上限或精简目标版本。")
        lines.append(f"  处理: {plan.reason}")
    return "\n".join(lines)
