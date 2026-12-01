"""匹配与视图裁剪的纯函数实现。

核心语义：
- 条件引用的路径必须在正文中存在、且对订阅方可见，所属子句才参与匹配；
  不满足的子句被整体跳过，其余独立子句仍可命中。
- 投递视图只包含领取时策略版本允许该订阅方读取、且正文中存在的路径。
"""
from __future__ import annotations

import copy
from typing import Any, Iterable, Mapping

from .policy import Clause, Subscription

MISSING = object()


def lookup(body: Mapping[str, Any], path: str) -> Any:
    """按点分路径取值，不存在时返回 MISSING。"""
    node: Any = body
    for part in path.split("."):
        if not isinstance(node, Mapping) or part not in node:
            return MISSING
        node = node[part]
    return node


def is_visible(visible_paths: Iterable[str], path: str) -> bool:
    """路径本身被列出，或其某个祖先路径被列出，即视为可见。"""
    return any(
        path == configured or path.startswith(configured + ".")
        for configured in visible_paths
    )


def clause_participates(
    clause: Clause, body: Mapping[str, Any], visible_paths: Iterable[str]
) -> bool:
    """子句引用的全部路径都存在且可见时才参与匹配。"""
    visible = tuple(visible_paths)
    return all(
        lookup(body, cond.path) is not MISSING and is_visible(visible, cond.path)
        for cond in clause.conditions
    )


def clause_matches(clause: Clause, body: Mapping[str, Any]) -> bool:
    """子句内所有相等条件成立（调用前应先确认子句参与匹配）。"""
    return all(lookup(body, cond.path) == cond.equals for cond in clause.conditions)


def record_matches(
    subscription: Subscription,
    body: Mapping[str, Any],
    visible_paths: Iterable[str],
) -> bool:
    """任一参与匹配的独立子句命中，记录即对该订阅方匹配。"""
    visible = tuple(visible_paths)
    return any(
        clause_participates(clause, body, visible) and clause_matches(clause, body)
        for clause in subscription.clauses
    )


def build_view(body: Mapping[str, Any], visible_paths: Iterable[str]) -> dict:
    """按可见字段路径裁剪正文，只保留存在且可见的路径。"""
    view: dict[str, Any] = {}
    for path in sorted(visible_paths):
        value = lookup(body, path)
        if value is MISSING:
            continue
        _set_path(view, path, copy.deepcopy(value))
    return view


def _set_path(target: dict, path: str, value: Any) -> None:
    parts = path.split(".")
    node = target
    for part in parts[:-1]:
        nxt = node.get(part)
        if not isinstance(nxt, dict):
            nxt = {}
            node[part] = nxt
        node = nxt
    node[parts[-1]] = value
