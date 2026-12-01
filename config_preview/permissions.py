"""查看者与用户组。

* :data:`PUBLIC_GROUP` —— 公开组，普通查看者属于它；
* :data:`ADMIN_GROUP` —— 受限内容所属的管理组。

源字段声明自己的 ``visible_to`` 组集合；查看者携带 ``groups``。两个集合只要有
交集，查看者就有权了解该源。组名是开放的，因此也可以构造其他级别的查看者。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable

PUBLIC_GROUP = "public"
ADMIN_GROUP = "admin"

PUBLIC_GROUPS = frozenset({PUBLIC_GROUP})
ADMIN_GROUPS = frozenset({PUBLIC_GROUP, ADMIN_GROUP})


def normalize_groups(groups: Iterable[str] | str) -> frozenset[str]:
    """把组名集合规范化为不可变集合，并做基本校验。"""

    if isinstance(groups, str):
        groups = (groups,)
    result: set[str] = set()
    for group in groups:
        if not isinstance(group, str) or not group.strip():
            raise ValueError("用户组必须是非空字符串")
        result.add(group.strip())
    if not result:
        raise ValueError("查看者或源字段至少需要一个用户组")
    return frozenset(result)


@dataclass(frozen=True, slots=True, init=False)
class Viewer:
    """一个查看者及其所属用户组。"""

    name: str
    groups: frozenset[str]

    def __init__(
        self, name: str = "viewer", groups: Iterable[str] | str = PUBLIC_GROUPS
    ) -> None:
        if not isinstance(name, str) or not name.strip():
            raise ValueError("查看者名称必须是非空字符串")
        object.__setattr__(self, "name", name)
        object.__setattr__(self, "groups", normalize_groups(groups))

    def can_see(self, visible_to: frozenset[str]) -> bool:
        """查看者是否能了解可见组为 ``visible_to`` 的内容。"""

        return bool(self.groups & visible_to)


def ordinary_viewer(name: str = "ordinary") -> Viewer:
    """普通查看者（只能看到公开组内容）。"""

    return Viewer(name=name, groups=PUBLIC_GROUPS)


def admin_viewer(name: str = "admin") -> Viewer:
    """管理员查看者（可看到公开组和管理组内容）。"""

    return Viewer(name=name, groups=ADMIN_GROUPS)


__all__ = [
    "ADMIN_GROUP",
    "ADMIN_GROUPS",
    "PUBLIC_GROUP",
    "PUBLIC_GROUPS",
    "Viewer",
    "admin_viewer",
    "normalize_groups",
    "ordinary_viewer",
]
