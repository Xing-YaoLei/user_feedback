# AI-019 — Interleaved tool-call arguments: which call a seal belongs to

Implementation of the original prompt in this directory, using **only the
Python 3.11 standard library**.

## The problem

One connection interleaves the argument fragments of two tool calls. The outer
layer is one JSON message per line:

```
[channel, kind, payload]\n
```

* `channel` — an integer; a channel number may be reused once its previous
  generation has been sealed.
* `kind` — `"open"` (first fragment of a generation), `"more"` (continuation),
  or `"seal"` (last fragment, may be empty).
* `payload` — a fragment of the call's argument. Concatenating every fragment
  of one generation in arrival order yields a document that is **itself JSON**.

The two channels' seal order is not fixed. The full argument must be available
as soon as the seal message has arrived, while the other channel keeps waiting.
A reader may be migrated at any byte offset — including the middle of an outer
character — carrying at most 512 bytes of recovery state; events already
emitted must not appear again.

## Files

| file | role |
| --- | --- |
| `interleave.py` | the implementation: `StreamDemux` (+ `DemuxError`, `MAX_RECOVERY_BYTES`) |
| `streamgen.py` | adapts the provided `fixture` into `(stream, events, maturity offsets)` |
| `run_tests.py` | **local test entry point** (29 tests) |
| `demo.py` | end-to-end demonstration on 8 waves |
| `tools/measure.py` | snapshot size, throughput and memory readings |
| `tools/run_determinism.py` | proves snapshot bytes are stable across processes |
| `fixture.py`, `question.json` | original materials, unchanged |

## API

```python
from interleave import StreamDemux

demux = StreamDemux()
events = demux.feed(chunk)      # arbitrary bytes in, newly matured events out
events += demux.finish()        # end of stream

blob = demux.snapshot()         # <= 512 bytes, self-contained
resumed = StreamDemux.restore(blob)
```

Each event is `[channel, parsed_argument]` — the same shape the fixture
predicts. Events come out in stream order.

## How it meets each acceptance condition

### 1. Events: kind, value and order match the generator item for item
`feed()` returns an event the moment the `seal` line's terminating `\n` is
consumed. Fragment text is accumulated as *strings* (not parsed early), so the
inner document is parsed exactly once per generation, at seal time. The tests
compare full event lists against the fixture for whole-stream, single-byte and
25 random chunkings × 8 seeds.

### 2. Independent deadline: no under- or over-delivery while input is open
`MaturityTests` feeds **every byte prefix** of one wave and of the eight-wave
stream and asserts the published prefix equals exactly the events whose
maturity offset has been reached — never fewer (a stalled upstream does not
hold back a mature event; nothing is deferred to `finish()`), never more.

### 3. Interruption recovery
`RecoveryTests` migrates at **every** byte offset of one wave and of all eight
waves. The blob holds:

* the raw bytes of the partial outer line (undecoded — safe to stop inside a
  multi-byte UTF-8 character),
* the accumulated inner text of every still-open channel.

Sealed generations are removed the instant they publish, so the blob only ever
describes un-matured state; `published + resumed == expected` at every offset,
proving no event is repeated. Measured worst case: **204 bytes** (budget 512).
The eight-wave stream is continuous — `concat_waves` keeps offsets cumulative
and ordinals are the fixture's own channel/round data.

## Design notes

* **Why newline splitting is exact.** A JSON string may never contain a raw
  `\n`; the outer encoder escapes it, so a `0x0A` byte can only separate
  messages. Splitting on `b"\n"` therefore needs no incremental JSON state
  machine, and the partial line is stored as bytes.
* **Wrong-call risk is eliminated by generations.** `open` starts a fresh
  fragment list (replacing any residue on a reused channel), `more` appends,
  `seal` pops the list, joins and parses. A seal can thus only ever see its own
  generation's fragments — the crux of "which call does the seal belong to".
* **Bad lines are consumed, not replayed.** If a line raises, `feed()` still
  advances past it, because the peer cannot rewind; replaying would
  double-publish later events. A truncated final line at EOF is dropped
  silently (it never fully arrived); a complete line missing only its trailing
  newline is processed normally.
* **Determinism.** Snapshot is `MAGIC + base64(zlib(canonical JSON))` with
  sorted keys, so identical state yields identical bytes regardless of
  `PYTHONHASHSEED` (verified in `tools/run_determinism.py`).

## Running

Pinned interpreter (Python 3.11.16):

```sh
PY=/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python

$PY -I run_tests.py -v            # 29 tests
$PY -I demo.py                    # end-to-end demo
$PY -I tools/measure.py           # resource readings
$PY -I tools/run_determinism.py   # cross-process snapshot stability
```

Note: `-I` removes the script directory from `sys.path`; `run_tests.py` and
`demo.py` insert their own directory explicitly, so they work under isolation.

## Actual run conditions and results

Recorded on 2026-12-11 with `/usr/bin/clang++`-free pure-stdlib code (no C++
used — the task is pure Python):

| check | result |
| --- | --- |
| `run_tests.py` | 29/29 pass, ~4.3 s |
| stream, 1 wave (seed 13) | 1164 bytes, 42 lines, 14 events |
| stream, 8 waves (seeds 13–20) | 9309 bytes, 112 events |
| worst recovery blob, all offsets | **204 B** / 512 B budget |
| migration mid-`蓝` at byte 8918 | 106 published before, 6 after, 0 replayed |
| byte-wise throughput | ~5.2 MB/s |
| memory, 9309-byte stream | 8.6 kB current, 44.6 kB peak |
| snapshot determinism | identical across `PYTHONHASHSEED` 0/1/7/999 |

Public sample cross-checks: the first 48 bytes equal
`5b302c226f70656e222c227b5c22776f72225d0a5b312c226f70656e222c227b5c22776f72225d0a5b312c226d6f7265`,
the first event is `[0, {"word": "蓝\n光4243", "round": 0}]`, and the total is
14 events per wave.

## Coverage boundaries

* The 512-byte budget is verified for this generator's fragments. A generation
  whose accumulated open fragments exceed the budget raises `DemuxError` in
  `snapshot()` rather than silently truncating — the protocol cannot be resumed
  correctly from a clipped blob. (For this fixture the largest blob is 204 B,
  4× under budget.)
* Blank lines between messages are tolerated. Unknown `kind`, non-`int`
  channel, non-`str` payload and non-JSON inner arguments raise `DemuxError`.
* `feed()` accepts `bytes`-like objects; passing `str` raises `TypeError` so
  chunk boundaries are never confused with characters.
