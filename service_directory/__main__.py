"""A CLI-friendly entry point kept for smoke checks; not used by tests."""

from __future__ import annotations

import json
import sys

from .directory import ServiceDirectory
from .model import AliasRef, InstanceRef


def _ref(raw):
    if isinstance(raw, dict):
        if "alias" in raw:
            return AliasRef(raw["alias"])
        return InstanceRef(raw["instance"])
    raise ValueError(f"bad reference: {raw!r}")


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if len(argv) != 1:
        print("usage: python -m service_directory <config.json>", file=sys.stderr)
        return 2
    with open(argv[0], encoding="utf-8") as handle:
        raw = json.load(handle)
    aliases = {
        name: [_ref(ref) for ref in refs] for name, refs in raw.items()
    }
    directory = ServiceDirectory(aliases)
    for name in directory.alias_names:
        print(f"{name}: {', '.join(directory.identities(name))}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
