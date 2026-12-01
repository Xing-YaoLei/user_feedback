"""配置预览组件。

快速开始::

    from config_preview import Config, SourceField, concat, const, ref, select
    from config_preview import ordinary_viewer

    config = Config([
        SourceField("greeting", const("hello")),
        SourceField("reveal", const(True), visible_to="admin"),
        SourceField(
            "banner",
            select(ref("reveal"), const("restricted"), ref("greeting")),
        ),
    ])
    preview = config.preview(ordinary_viewer())
    preview["banner"].hidden  # True
    preview["greeting"].value  # "hello"
"""

from .errors import (
    ConfigValidationError,
    ErrorCode,
    ErrorLocation,
    EvalError,
)
from .expressions import (
    Concat,
    Const,
    Evaluation,
    Expression,
    Ref,
    Select,
    concat,
    const,
    evaluate_field,
    evaluate_fields,
    ref,
    select,
)
from .loader import (
    config_from_data,
    expression_from_data,
    load_config,
    preview_from_data,
    source_field_from_data,
    viewer_from_data,
)
from .permissions import (
    ADMIN_GROUP,
    ADMIN_GROUPS,
    PUBLIC_GROUP,
    PUBLIC_GROUPS,
    Viewer,
    admin_viewer,
    normalize_groups,
    ordinary_viewer,
)
from .preview import (
    HIDDEN,
    HIDDEN_TEXT,
    Config,
    Dependency,
    FieldPreview,
    FieldStatus,
    Preview,
    SourceField,
)

__all__ = [
    "ADMIN_GROUP",
    "ADMIN_GROUPS",
    "HIDDEN",
    "HIDDEN_TEXT",
    "PUBLIC_GROUP",
    "PUBLIC_GROUPS",
    "Concat",
    "Config",
    "ConfigValidationError",
    "Const",
    "Dependency",
    "ErrorCode",
    "ErrorLocation",
    "EvalError",
    "Evaluation",
    "Expression",
    "FieldPreview",
    "FieldStatus",
    "Preview",
    "Ref",
    "Select",
    "SourceField",
    "Viewer",
    "admin_viewer",
    "concat",
    "config_from_data",
    "const",
    "evaluate_field",
    "evaluate_fields",
    "expression_from_data",
    "load_config",
    "normalize_groups",
    "ordinary_viewer",
    "preview_from_data",
    "ref",
    "select",
    "source_field_from_data",
    "viewer_from_data",
]
