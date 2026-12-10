#!/usr/bin/env python3
"""Local test entry for AI-016: streaming annotation reader.

Run with the task interpreter:

    /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py

Every check below is derived from the public contract in question.json:

* ``fixture(seed)`` yields ``(wire_bytes, new_events)`` in order; chunking is
  free, but event kind/value/order must match item by item.
* Independent deadline: while the input stays open and upstream stalls, every
  matured event must already be readable -- zero under-sent, zero over-sent.
* Resume: arbitrary byte offsets, at most 256 bytes of state, no re-emission of
  events already published, half an annotation inside nested scope continues.
"""

from __future__ import annotations

from xml.sax.saxutils import escape as escape_xml

import random
import resource
import sys
import time
import tracemalloc

# Run from a script directory regardless of isolation flags: make this file's
# directory importable even under ``python -I``.
_HERE = str(__import__("pathlib").Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import annotations
import fixture


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------

def flatten(parts):
    """Expected event list for one fixture stream, in order."""
    return [event for _, events in parts for event in events]


def stream_of(parts):
    return b"".join(raw for raw, _ in parts)


def feed_chunks(chunks):
    reader = annotations.AnnotationReader()
    out = []
    for chunk in chunks:
        out.extend(reader.feed(chunk))
    out.extend(reader.finish())
    return out


def fixed_chunks(data, size):
    return [data[i:i + size] for i in range(0, len(data), size)]


def random_chunks(data, seed):
    rng = random.Random(seed)
    chunks = []
    pos = 0
    while pos < len(data):
        step = rng.randrange(1, 9)
        chunks.append(data[pos:pos + step])
        pos += step
    return chunks


def eight_wave_stream():
    """Eight fixture waves sharing one outermost root.

    Each wave contributes all of its children in order; the shared root carries
    the outer ``t`` binding every wave relies on.
    """
    parts = [(b'<root xmlns:t="urn:outer">', [])]
    expected = []
    for seed in range(1, 9):
        wave = fixture.fixture(seed)
        parts.extend(wave[1:-1])          # drop each wave's own <root>...</root>
        expected.extend(flatten(wave))
    parts.append((b"</root>", []))
    return parts, expected


def end_tag_positions(parts):
    """Byte offsets (exclusive) at which each entry's end tag completes."""
    positions = []
    pos = 0
    for raw, events in parts:
        pos += len(raw)
        if events:
            positions.append(pos)
    return positions


class Checker:
    def __init__(self):
        self.passed = 0
        self.failed = 0
        self.failures = []
        self.notes = []

    def check(self, name, condition, detail=""):
        if condition:
            self.passed += 1
            print("PASS  %s" % name)
        else:
            self.failed += 1
            self.failures.append((name, detail))
            print("FAIL  %s  %s" % (name, detail))

    def note(self, text):
        self.notes.append(text)
        print("      %s" % text)


# ---------------------------------------------------------------------------
# checks
# ---------------------------------------------------------------------------

def check_public_sample(c):
    parts = fixture.fixture(13)
    sample_hex = (
        "3c726f6f7420786d6c6e733a743d2275726e3a6f75746572223e"
        "3c743a763ee8939d0ae58589343234333c2f743a763e"
    )
    sample = bytes.fromhex(sample_hex)

    stream = stream_of(parts)
    c.check("sample.stream_prefix_matches_first_48_bytes",
            stream.startswith(sample),
            "prefix=%r" % stream[:len(sample)])
    c.check("sample.total_bytes_within_48", len(sample) <= 48, "len=%d" % len(sample))

    reader = annotations.AnnotationReader()
    got = []
    for i in range(len(sample)):
        got.extend(reader.feed(stream[i:i + 1]))
    c.check("sample.first_event_after_48_bytes",
            got == [["urn:outer", "蓝\n光4243"]], "got=%r" % (got,))
    c.check("sample.total_event_count_is_12", len(flatten(parts)) == 12,
            "n=%d" % len(flatten(parts)))


def check_fixture_chunkings(c):
    for seed in [13, 1, 2, 7, 99]:
        parts = fixture.fixture(seed)
        expected = flatten(parts)
        stream = stream_of(parts)
        cases = {
            "bytewise": fixed_chunks(stream, 1),
            "size2": fixed_chunks(stream, 2),
            "size3": fixed_chunks(stream, 3),
            "size7": fixed_chunks(stream, 7),
            "whole": [stream],
            "random31": random_chunks(stream, 31),
            "random:seed": random_chunks(stream, seed),
        }
        for label, chunks in cases.items():
            got = feed_chunks(chunks)
            c.check("fixture(seed=%d).%s" % (seed, label), got == expected,
                    "expected=%r got=%r" % (expected, got))
        c.note("fixture(seed=%d): bytes=%d events=%d" % (seed, len(stream), len(expected)))


def check_deadline(c):
    """No EOF: feed everything but the final </root>, events must already be out."""
    parts = fixture.fixture(13)
    stream = stream_of(parts)
    expected = flatten(parts)
    body = stream[: stream.rfind(b"</root>")]
    reader = annotations.AnnotationReader()
    got = []
    for i in range(len(body)):
        got.extend(reader.feed(body[i:i + 1]))
    c.check("deadline.all_events_before_root_close", got == expected,
            "n=%d vs %d" % (len(got), len(expected)))
    c.check("deadline.no_event_after_finish_with_open_entry",
            reader.finish() == [], "finish produced events")

    # Event count after k bytes must equal the number of end tags completed by
    # k bytes: no under-send, no over-send, at every byte position.
    positions = end_tag_positions(parts)
    reader = annotations.AnnotationReader()
    mismatches = []
    seen = 0
    for k in range(1, len(stream) + 1):
        new = reader.feed(stream[k - 1:k])
        seen += len(new)
        expected_count = sum(1 for p in positions if p <= k)
        if seen != expected_count:
            mismatches.append((k, seen, expected_count))
    c.check("deadline.per_byte_send_count_exact", not mismatches,
            "first mismatch %r" % (mismatches[:3],))

    # A long silence after the last end tag must not delay anything.
    reader = annotations.AnnotationReader()
    got = reader.feed(body)
    c.check("deadline.single_feed_before_root_close", got == expected,
            "n=%d vs %d" % (len(got), len(expected)))


def check_snapshot_limit(c, label, parts):
    stream = stream_of(parts)
    reader = annotations.AnnotationReader()
    sizes = []
    for b in stream:
        sizes.append(len(reader.snapshot()))
        reader.feed(bytes([b]))
    sizes.append(len(reader.snapshot()))
    c.check("%s.snapshot_max_le_256" % label, max(sizes) <= annotations.MAX_RESUME_BYTES,
            "max=%d limit=%d" % (max(sizes), annotations.MAX_RESUME_BYTES))
    c.note("%s: snapshot bytes min=%d max=%d at_offset=%d" %
           (label, min(sizes), max(sizes), sizes.index(max(sizes))))
    return sizes


def check_migration(c, label, parts, offsets):
    stream = stream_of(parts)
    expected = flatten(parts)
    failures = []
    for offset in offsets:
        head = stream[:offset]
        tail = stream[offset:]

        reader = annotations.AnnotationReader()
        published = list(reader.feed(head))
        blob = reader.snapshot()
        if len(blob) > annotations.MAX_RESUME_BYTES:
            failures.append((offset, "blob=%d" % len(blob)))
            continue
        resumed = annotations.AnnotationReader.restore(blob)
        continued = list(resumed.feed(tail)) + list(resumed.finish())
        if published + continued != expected:
            failures.append((offset, "published=%d continued=%d total=%d expected=%d"
                             % (len(published), len(continued),
                                len(published + continued), len(expected))))
    c.check("%s.migration_every_offset_%d_points" % (label, len(offsets)),
            not failures, "failures=%r" % (failures[:5],))


def check_eight_waves(c):
    parts, expected = eight_wave_stream()
    stream = stream_of(parts)
    c.check("eight_waves.event_count_96", len(expected) == 96, "n=%d" % len(expected))

    got = feed_chunks(fixed_chunks(stream, 1))
    c.check("eight_waves.bytewise_events", got == expected, "n=%d vs %d" % (len(got), len(expected)))

    # Wave boundaries: after wave k's children, the next wave's nested group
    # still resolves the shared outer binding / its own inner rebinding.
    check_snapshot_limit(c, "eight_waves", parts)
    check_migration(c, "eight_waves", parts,
                    offsets=range(0, len(stream) + 1))

    # Half an annotation inside nested scope: cut inside the second wave's
    # group content (multibyte + escaped text) and resume.
    nested = b"<group xmlns:t=\"urn:inner\">"
    idx = stream.find(nested, len(stream) // 2)
    cut = idx + len(nested) + 1  # one byte into the inner text
    reader = annotations.AnnotationReader()
    published = list(reader.feed(stream[:cut]))
    blob = reader.snapshot()
    resumed = annotations.AnnotationReader.restore(blob)
    continued = list(resumed.feed(stream[cut:])) + list(resumed.finish())
    c.check("eight_waves.nested_half_annotation_resume",
            published + continued == expected,
            "cut=%d blob=%d" % (cut, len(blob)))
    c.note("eight_waves: bytes=%d events=%d resume_blob_at_midgroup=%d" %
           (len(stream), len(expected), len(blob)))


def check_edge_cases(c):
    doc = (
        b'<root xmlns="urn:d" xmlns:t="urn:o" xmlns:x="urn:x">'
        b'<v>plain&amp;text</v>'
        b'<t:v>a&#x1F33F;b&#20013;c</t:v>'
        b'<group xmlns:t="urn:i"><t:v><![CDATA[raw<&>]]>tail</t:v></group>'
        b'<t:v>after-<!-- c > c -->rest</t:v>'
        b'<x:v>xml-ns</x:v>'
        b'<empty/>'
        b'</root>'
    )
    expected = [
        ["urn:d", "plain&text"],
        ["urn:o", "a\U0001F33Fb中c"],
        ["urn:i", "raw<&>tail"],
        ["urn:o", "after-rest"],
        ["urn:x", "xml-ns"],
    ]
    c.check("edge.default_namespace_and_rebind_restore",
            feed_chunks(fixed_chunks(doc, 1)) == expected,
            "got=%r" % (feed_chunks(fixed_chunks(doc, 1)),))

    # Split multibyte characters and entities across chunk boundaries.
    got = feed_chunks(random_chunks(doc, 5))
    c.check("edge.random_chunking", got == expected, "got=%r" % (got,))

    # xml: prefix special binding and self-closing element emit nothing.
    doc2 = b'<r><a xmlns:xml="urn:wrong"><xml:v>x</xml:v></a></r>'
    c.check("edge.xml_prefix_reserved", feed_chunks([doc2]) == [
        ["http://www.w3.org/XML/1998/namespace", "x"],
    ], "got=%r" % (feed_chunks([doc2]),))

    # Whitespace between entries under a container must not become an event.
    doc3 = b'<r xmlns:t="urn:o">\n  <t:v>x</t:v>\n  <t:v>y</t:v>\n</r>'
    c.check("edge.container_whitespace_not_emitted",
            feed_chunks([doc3]) == [["urn:o", "x"], ["urn:o", "y"]],
            "got=%r" % (feed_chunks([doc3]),))

    # Markup markers split across chunk boundaries: the body of a comment or
    # CDATA section may itself contain '>', so waiting for the marker to be
    # complete before interpreting it matters.
    split_cases = {
        "comment_marker_split": (
            b'<r xmlns:t="urn:o"><t:v>a<!-- x > y -->b</t:v></r>',
            [["urn:o", "ab"]],
        ),
        "cdata_marker_split": (
            b'<r xmlns:t="urn:o"><t:v>a<![CDATA[x > y]]>b</t:v></r>',
            [["urn:o", "ax > yb"]],
        ),
        "pi_marker_split": (
            b'<r xmlns:t="urn:o"><t:v>a<?pi x > y ?>b</t:v></r>',
            [["urn:o", "ab"]],
        ),
    }
    for name, (doc, expected) in split_cases.items():
        ok = True
        detail = ""
        for cut in range(1, 12):
            chunks = [doc[:cut], doc[cut:]]
            got = feed_chunks(chunks)
            if got != expected:
                ok = False
                detail = "cut=%d got=%r" % (cut, got)
                break
        c.check("edge.%s" % name, ok, detail)
        # Also every single-byte split point across the whole document.
        c.check("edge.%s_bytewise" % name,
                feed_chunks(fixed_chunks(doc, 1)) == expected,
                "got=%r" % (feed_chunks(fixed_chunks(doc, 1)),))

    # Migration across markup markers that are only partially received.
    markup_doc = (
        b'<r xmlns:t="urn:o"><t:v>a<!-- x > y -->b</t:v>'
        b'<t:v>c<![CDATA[<&>]]>d</t:v><g xmlns:t="urn:i"><t:v>e</t:v></g></r>'
    )
    markup_expected = [["urn:o", "ab"], ["urn:o", "c<&>d"], ["urn:i", "e"]]
    failures = []
    for cut in range(0, len(markup_doc) + 1):
        reader = annotations.AnnotationReader()
        published = list(reader.feed(markup_doc[:cut]))
        blob = reader.snapshot()
        resumed = annotations.AnnotationReader.restore(blob)
        continued = list(resumed.feed(markup_doc[cut:])) + list(resumed.finish())
        if published + continued != markup_expected:
            failures.append((cut, published + continued))
    c.check("edge.migration_across_markup_markers", not failures,
            "failures=%r" % (failures[:3],))

    # DOCTYPE with an internal subset may contain '>' inside the '[...]'.
    doc4 = (
        b'<!DOCTYPE r [<!ENTITY e "x>y">]>'
        b'<r xmlns:t="urn:o"><t:v>v&#49;</t:v></r>'
    )
    c.check("edge.doctype_internal_subset",
            feed_chunks(fixed_chunks(doc4, 1)) == [["urn:o", "v1"]],
            "got=%r" % (feed_chunks(fixed_chunks(doc4, 1)),))


def oracle_events(xml_bytes):
    """Reference events for a whole document, via the stdlib XML parser.

    Only valid for documents whose leaves are text-only (no comments inside a
    leaf), which is what the generator below produces.
    """
    import xml.etree.ElementTree as ET

    root = ET.fromstring(xml_bytes)
    events = []

    def uri(tag):
        if tag.startswith("{"):
            return tag[1:].split("}", 1)[0]
        return ""

    def walk(elem):
        if len(elem) == 0:
            text = elem.text or ""
            if text:
                events.append([uri(elem.tag), text])
            return
        if elem.text and elem.text.strip():
            events.append([uri(elem.tag), elem.text])
        for child in elem:
            walk(child)
        if elem.tail and elem.tail.strip():
            events.append([uri(elem.tag), elem.tail])

    walk(root)
    return events


def check_oracle_cross(c):
    """Randomise local prefix rebinding and compare against ElementTree."""
    import xml.etree.ElementTree as ET

    rng = random.Random(2026)
    samples = ["蓝\n光", "Café", "🌿<&", '引号"', "space  x", "tab\tx"]
    failures = 0

    def leaf_text():
        return rng.choice(samples) + str(rng.randrange(100))

    def build_group(prefix_uri, depth):
        """Return (xml_bytes, events) for a <g> that rebinds ``t``."""
        body = bytearray(('<g xmlns:t="%s">' % prefix_uri).encode())
        events = []
        for _ in range(rng.randrange(1, 4)):
            if depth > 1 and rng.random() < 0.3:
                inner = rng.choice(["urn:inner", "urn:deep"])
                raw, evs = build_group(inner, depth - 1)
                body += raw
                events.extend(evs)
            else:
                # sometimes use an outer binding "o" that survives the group
                prefix = "t" if rng.random() < 0.8 else "o"
                uri = prefix_uri if prefix == "t" else "urn:outer"
                value = leaf_text()
                body += ('<%s:v>%s</%s:v>' % (
                    prefix, escape_xml(value), prefix)).encode()
                events.append([uri, value])
        body += b"</g>"
        return bytes(body), events

    for trial in range(40):
        doc = bytearray(b'<root xmlns:t="urn:outer" xmlns:o="urn:outer">')
        expected = []
        for _ in range(rng.randrange(3, 8)):
            if rng.random() < 0.5:
                value = leaf_text()
                doc += ('<t:v>%s</t:v>' % escape_xml(value)).encode()
                expected.append(["urn:outer", value])
            else:
                inner = rng.choice(["urn:inner", "urn:outer", "urn:third"])
                raw, evs = build_group(inner, rng.choice([1, 2]))
                doc += raw
                expected.extend(evs)
        doc += b"</root>"
        doc = bytes(doc)

        try:
            want = oracle_events(doc)
        except ET.ParseError as exc:
            c.note("oracle parse error (skipped): %s" % exc)
            continue
        if want != expected:
            failures += 1
            c.note("trial=%d expected-model mismatch want=%r expected=%r"
                   % (trial, want, expected))
            continue
        for label, chunks in (
            ("bytewise", fixed_chunks(doc, 1)),
            ("random", random_chunks(doc, trial)),
            ("size5", fixed_chunks(doc, 5)),
        ):
            got = feed_chunks(chunks)
            if got != want:
                failures += 1
                c.note("trial=%d %s mismatch got=%r want=%r" % (trial, label, got, want))
                break
    c.check("oracle.random_documents_match_elementtree", failures == 0,
            "failures=%d" % failures)


def measure_resources():
    parts, expected = eight_wave_stream()
    stream = stream_of(parts)

    tracemalloc.start()
    t0 = time.perf_counter()
    got = feed_chunks(fixed_chunks(stream, 1))
    elapsed = time.perf_counter() - t0
    current, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return {
        "bytes": len(stream),
        "events": len(got),
        "ok": got == expected,
        "elapsed_ms": elapsed * 1000.0,
        "tracemalloc_peak_bytes": peak,
        "maxrss_bytes": rss,
    }


def main():
    c = Checker()
    started = time.perf_counter()

    check_public_sample(c)
    check_fixture_chunkings(c)
    check_deadline(c)

    parts13 = fixture.fixture(13)
    check_snapshot_limit(c, "fixture13", parts13)
    check_migration(c, "fixture13", parts13, offsets=range(0, len(stream_of(parts13)) + 1))

    check_eight_waves(c)
    check_edge_cases(c)
    check_oracle_cross(c)

    stats = measure_resources()
    c.check("resource.bytewise_eight_waves_ok", stats["ok"], "stats=%r" % (stats,))
    c.note("resource: bytes=%d events=%d elapsed=%.2fms tracemalloc_peak=%dB maxrss=%dB"
           % (stats["bytes"], stats["events"], stats["elapsed_ms"],
              stats["tracemalloc_peak_bytes"], stats["maxrss_bytes"]))

    total = time.perf_counter() - started
    print()
    print("=" * 64)
    print("checks: %d passed, %d failed" % (c.passed, c.failed))
    print("python: %s" % sys.version.split()[0])
    print("total: %.2fs" % total)
    if c.failed:
        for name, detail in c.failures:
            print("FAILED %s: %s" % (name, detail))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
