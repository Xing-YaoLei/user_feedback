"""CODE-009 最优沿用簇名时的样本证据 —— 簇归属复核组件。"""

from .core import (
    STATUS_KEEP,
    STATUS_MAY,
    STATUS_RENAME,
    analyze,
    analyze_base,
    analyze_extended,
    analyze_json_text,
    hungarian_max,
    pair_review,
    review_from_scan,
    scan_rows,
)

__all__ = [
    "STATUS_KEEP",
    "STATUS_MAY",
    "STATUS_RENAME",
    "analyze",
    "analyze_base",
    "analyze_extended",
    "analyze_json_text",
    "hungarian_max",
    "pair_review",
    "review_from_scan",
    "scan_rows",
]

__version__ = "1.0.0"
