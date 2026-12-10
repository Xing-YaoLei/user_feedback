# AI-021 — 音频标注里的 Base64 在半个字符组处换块

Incremental, resumable parser for XML-transported acoustic samples.

## Problem

Acoustic samples arrive as XML fragments::

```
<audio><clip id="0">e2FOQooYb \n0pMEW2vSZ/X6A3+H69CLVDNLRhu2bnk1uMv</clip>...</audio>
```

* Each entry's payload is Base64 in which XML whitespace (space, tab, CR, LF)
  may be injected anywhere — including *inside* a four-character Base64 group.
* Network chunks do not respect quartet alignment; a connection may also pause
  right after an entry's closing marker.
* An entry's id comes from its outer `<clip id="…">` marker.
* Once a `</clip>` end marker has fully arrived, the entry must immediately
  publish `[id, decoded_byte_count, crc32]`.  An entry that has not ended must
  stay invisible.
* The same input under any segmentation must produce the same event order and
  values.
* A parser receiving a mid-entry checkpoint plus only the remaining bytes must
  reproduce the identical checksum for the in-flight entry.  The checkpoint is
  capped at **256 bytes**.

## Files

| file | role |
|---|---|
| `question.json` | task statement and public acceptance conditions |
| `fixture.py` | supplied generator: `fixture(seed)` → `[(wire_bytes, new_events)]` |
| `stream_parser.py` | the implementation (`ClipStreamParser`, `parse_chunks`) |
| `run_tests.py` | local test entry point (standard library only) |

## Run

```sh
/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python \
  -I run_tests.py
```

## API

```python
from stream_parser import ClipStreamParser

p = ClipStreamParser()
for chunk in chunks:               # arbitrary byte splits
    for event in p.feed(chunk):    # [id: str, nbytes: int, crc32: int]
        print(event)

snap = p.snapshot()                # ASCII bytes, <= 256
q = ClipStreamParser.from_snapshot(snap)
for event in q.feed(remaining_bytes):
    ...
```

## Design

* **Quartet-safe decoding.** Each payload chunk is whitespace-stripped,
  validated against the Base64 alphabet, appended to ≤ 3 carried characters,
  and only whole quartets are decoded.  The leftovers become part of the
  migration state.  Because the running `zlib.crc32` is folded in per quartet,
  state stays O(1) in payload length: a 10 KB entry checkpoints in 58 bytes.
* **End marker as an automaton.** Inside an entry, `</clip` (optionally
  followed by whitespace and `>`) is recognised by a 6-state automaton; the
  moment a tag can no longer be the end marker its bytes are dropped, so
  arbitrary tags never inflate memory or the checkpoint.
* **Publication timing.** Events are appended in the same call that consumes
  the closing `>`, exactly once, in input order.  Nothing is buffered for later
  emission, so a stalled-but-open input exposes every matured event and nothing
  more.
* **Bounded state.** Out-of-entry tag buffering is capped at 112 bytes, ids
  at 48 JSON-escaped bytes; the serialized skeleton is 46 bytes.  Worst case
  measured in `run_tests.py` is 172 bytes (opening-tag branch) and 106 bytes
  (mid-entry branch with 10 KB payload, widest id, partial end tag).

## Verified (see `run_tests.py` output)

* Sample agreement: first 48 wire bytes, first event `["0", 33, 4276638519]`,
  13 events total.
* Fixture-declared segment timing: each segment publishes exactly its declared
  events.
* Segmentation invariance: single blob, per-byte, stride 3, stride 5, 200
  random chunkings, splits after and inside every `</clip>`, empty chunks.
* Latency: per-byte maturity with zero early/late events; an entry one byte
  short of `>` stays invisible.
* Recovery: snapshot/resume at *every* byte offset of the 13-event stream and
  at 300 random offsets; 8 waves under one root with 120 random resumes and no
  re-emission; all checksums identical to an uninterrupted run.
* Budget: adversarial checkpoint states (longest opening tag, widest id, 3
  pending quartet chars, 10 KB payload, partial end tag) all ≤ 256 bytes and
  round-trip byte-identical.
* Cross-check (out-of-tree script): the incremental event list equals an
  independent whole-document decoder's output for all 8 waves (104 events),
  which in turn equals the fixture's declared events.
