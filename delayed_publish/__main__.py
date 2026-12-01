"""``python3 -m delayed_publish`` runs the end-to-end walkthrough."""

from __future__ import annotations

import runpy
import sys
from pathlib import Path


def main() -> None:
    demo = Path(__file__).resolve().parents[1] / "examples" / "demo.py"
    if not demo.exists():  # pragma: no cover - installed layout
        raise SystemExit("examples/demo.py is not available in this checkout")
    sys.argv = [str(demo)]
    runpy.run_path(str(demo), run_name="__main__")


if __name__ == "__main__":
    main()
