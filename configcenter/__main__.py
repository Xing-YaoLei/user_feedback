"""Allow ``python3 -m configcenter`` to run the demo."""

from __future__ import annotations

import sys

from .demo import main

if __name__ == "__main__":
    sys.exit(main())
