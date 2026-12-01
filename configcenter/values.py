"""Value normalisation and the delete sentinel.

Configuration values are restricted to JSON data so that they can be compared,
deep-copied and fingerprinted deterministically.  ``1``, ``True`` and ``"1"``
stay distinct because comparisons use canonical JSON text, not Python ``==``.
"""

from __future__ import annotations

import json
from typing import Any

from .errors import InvalidValueError


class _Delete:
    """Singleton sentinel used by delete mutations."""

    __slots__ = ()

    def __repr__(self) -> str:  # pragma: no cover - trivial
        return "DELETE"

    def __copy__(self) -> "_Delete":
        return self

    def __deepcopy__(self, memo: dict[int, Any]) -> "_Delete":
        return self

    def __reduce__(self):  # pragma: no cover - trivial
        return (_delete_singleton, ())


def _delete_singleton() -> "_Delete":
    return DELETE


DELETE = _Delete()


def _check_json_shape(value: Any, path: str = "$") -> None:
    if value is None or isinstance(value, (str, bool, int, float)):
        return
    if isinstance(value, list):
        for index, item in enumerate(value):
            _check_json_shape(item, f"{path}[{index}]")
        return
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str):
                raise InvalidValueError(
                    f"{path} contains a non-string object key {key!r}; "
                    "configuration object keys must be strings"
                )
            _check_json_shape(item, f"{path}.{key}")
        return
    raise InvalidValueError(
        f"{path} has unsupported type {type(value).__name__}; "
        "configuration values must be JSON-compatible"
    )


def normalize_value(value: Any) -> Any:
    """Validate a value and return a detached plain-JSON copy."""

    if value is DELETE:
        return DELETE
    _check_json_shape(value)
    try:
        text = json.dumps(
            value,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        )
    except (TypeError, ValueError) as exc:
        raise InvalidValueError(f"value is not JSON-compatible: {exc}") from exc
    return json.loads(text)


def canonical_value(value: Any) -> str:
    """Return canonical JSON text used for equality and diff fingerprints."""

    if value is DELETE:
        return '{"$delete":true}'
    _check_json_shape(value)
    try:
        return json.dumps(
            value,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        )
    except (TypeError, ValueError) as exc:
        raise InvalidValueError(f"value is not JSON-compatible: {exc}") from exc
