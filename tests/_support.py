"""测试公共引导与额外合成夹具。

该文件名不以 ``test`` 开头，不会被 unittest discover 收集；各测试模块
在导入它之前先把 ``tests/`` 与项目根目录加入 ``sys.path``，因此无论
从项目根运行 ``python3 -B -m unittest discover -s tests -v``，还是直接
运行单个测试文件，都能导入 ``config_pack_loader`` 与本模块。
"""

from __future__ import annotations

import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
for _p in (str(ROOT), str(HERE)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from config_pack_loader import DictBlock, ConfigVersion  # noqa: E402
from config_pack_loader import scenario as scen  # noqa: E402

# —— 扩展场景：v1 还引用一块新旧不共享的旧字典，且被旧读者持有 ——
LEGACY_ID = "blk:legacy-dict"
LEGACY_SIZE = 36
LEGACY_READER = "reader-old-3"

#: 标准四块 + 旧版本独有块；初始占用 224 + 36 = 260。
LEGACY_LOADED: tuple[str, ...] = scen.LOADED_BLOCKS + (LEGACY_ID,)
LEGACY_USAGE = scen.LOADED_USAGE + LEGACY_SIZE  # 260
#: 该容量下 R = 260 + 120 - 272 = 108；无持有缓存最多回收 104，缺口 4，
#: 恰好需要逐出被旧读者持有的 legacy(36)。释放后贪心选出
#: catalog(40)+prices(40)+legacy(36)=116，顺序峰值 264。
LEGACY_CAPACITY = 272


def legacy_blocks() -> dict[str, DictBlock]:
    """在标准块目录上追加一块旧版本独有大字典。"""
    blocks = scen.canonical_blocks()
    blocks[LEGACY_ID] = DictBlock(
        block_id=LEGACY_ID,
        size=LEGACY_SIZE,
        payload={
            "legacy-only": {f"old-entry-{i:03d}": {"v": i} for i in range(48)}
        },
    )
    return blocks


def legacy_versions() -> dict[str, ConfigVersion]:
    """v1 = 共享大字典 + 旧独有字典；v2 与标准场景相同。"""
    return {
        scen.ACTIVE_V1: ConfigVersion(
            scen.ACTIVE_V1,
            (scen.SHARED_ID, LEGACY_ID),
        ),
        scen.TARGET_V2: scen.canonical_versions()[scen.TARGET_V2],
    }
