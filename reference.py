"""Reference model for AI-030, used by the tests as an independent oracle.

Deliberately written in the most naive way possible (whole logical rounds,
string slicing by Python code points) so that it shares no code path with
``processor.DraftProcessor``.
"""

from __future__ import annotations

import json
from typing import Dict, Iterable, List, Tuple

Event = List[object]


def expected_events(parts: Iterable[Tuple[bytes, List[Event]]]) -> List[Event]:
    """Flatten the fixture's expected events, in order."""
    out: List[Event] = []
    for _raw, events in parts:
        out.extend([list(e) for e in events])
    return out


def simulate(parts: Iterable[Tuple[bytes, List[Event]]]) -> List[Event]:
    """Recompute the events purely from the wire bytes.

    Independent of the fixture's ``events`` column: parses every record and
    applies a plain dict-of-strings state machine.
    """
    drafts: Dict[int, str] = {}
    out: List[Event] = []
    for raw, _events in parts:
        record = json.loads(raw.decode("utf-8"))
        channel, op, arg = record[0], record[1], record[2]
        if op == "draft":
            drafts[channel] = drafts.get(channel, "") + arg
        elif op == "rewind":
            assert isinstance(arg, int) and arg >= 0
            draft = drafts.get(channel, "")
            drafts[channel] = draft[: max(0, len(draft) - arg)]
        elif op == "commit":
            draft = drafts.get(channel, "")
            assert 0 <= arg <= len(draft), (channel, arg, draft)
            out.append([channel, draft[:arg]])
            drafts[channel] = draft[arg:]
        elif op == "close":
            drafts[channel] = ""
        else:  # pragma: no cover
            raise AssertionError(op)
    return out


def stream_bytes(parts: Iterable[Tuple[bytes, List[Event]]]) -> bytes:
    return b"".join(raw for raw, _ in parts)
