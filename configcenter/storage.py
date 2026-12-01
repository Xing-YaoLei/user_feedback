"""File-backed state adapter.

The center itself is deliberately storage agnostic: it hands out a plain JSON
document via :meth:`ConfigCenter.to_state` and accepts one via
``from_state``.  ``JsonStateStore`` is the small adapter used to persist that
document atomically, which also demonstrates that credentials survive a
process restart (they carry their own signed mutations).
"""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Any, Mapping, Optional, Union

from .center import ConfigCenter


class JsonStateStore:
    """Read / write catalog state as a single JSON file."""

    def __init__(self, path: Union[str, os.PathLike[str]]) -> None:
        self.path = Path(path)

    def save(self, center: ConfigCenter) -> Path:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(
            center.to_state(),
            sort_keys=True,
            indent=2,
            ensure_ascii=False,
        )
        # Write next to the target and swap, so a reader never sees half a file.
        handle = tempfile.NamedTemporaryFile(
            "w",
            encoding="utf-8",
            dir=self.path.parent,
            prefix=self.path.name + ".",
            suffix=".tmp",
            delete=False,
        )
        try:
            with handle:
                handle.write(payload)
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(handle.name, self.path)
        except BaseException:
            try:
                os.unlink(handle.name)
            except OSError:
                pass
            raise
        return self.path

    def read(self) -> Mapping[str, Any]:
        with self.path.open("r", encoding="utf-8") as handle:
            return json.load(handle)

    def load(
        self,
        *,
        clock: Optional[object] = None,
        secret: Optional[bytes] = None,
        credential_ttl_seconds: Optional[float] = None,
    ) -> ConfigCenter:
        return ConfigCenter.from_state(
            self.read(),
            clock=clock,
            secret=secret,
            credential_ttl_seconds=credential_ttl_seconds,
        )
