"""Run the determinism probe in subprocesses with different hash seeds."""

from __future__ import annotations

import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PROBE = os.path.join(HERE, "determinism.py")


def main() -> int:
    digests = []
    for seed in ("0", "1", "7", "999"):
        env = dict(os.environ, PYTHONHASHSEED=seed)
        out = subprocess.run([sys.executable, "-I", PROBE], env=env,
                             capture_output=True, text=True, check=True)
        digest = out.stdout.strip()
        digests.append(digest)
        print(f"PYTHONHASHSEED={seed:>3}  {digest[:32]}")
    unique = set(digests)
    print("deterministic" if len(unique) == 1 else f"NON-DETERMINISTIC: {len(unique)} variants")
    return 0 if len(unique) == 1 else 1


if __name__ == "__main__":
    raise SystemExit(main())
