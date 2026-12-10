"""Assert snapshot bytes are deterministic across processes / hash seeds.

Prints one hash per run; ``tools/check_determinism.sh`` compares them.
"""

from __future__ import annotations

import hashlib
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import streamgen
from interleave import StreamDemux

stream, events, maturity = streamgen.concat_waves(range(13, 21))
digest = hashlib.sha256()
demux = StreamDemux()
for off in range(len(stream) + 1):
    if off:
        demux.feed(stream[off - 1:off])
    digest.update(demux.snapshot())
print(digest.hexdigest())
