"""Incremental CSV parser for arbitrarily chunked UTF-8 byte streams (AI-023).

A training-label CSV row is a quoted-field record in the common Excel/RFC 4180
dialect produced by csv.writer(..., newline=""):

* fields are separated by the comma byte 0x2C;
* a field may be wrapped in quote bytes 0x22;
* inside a quoted field, two consecutive quote bytes decode to one literal
  quote;
* commas, real CRLF (0x0D 0x0A) and bare LF (0x0A) inside quoted fields are
  ordinary field content and are preserved exactly;
* non-ASCII text is UTF-8 encoded on the wire.

Maturity rule
-------------
A record is returned by CsvStreamParser.feed only when its record terminator
(the CRLF after the closing quote, or a bare LF/CR outside quotes) has been
fully consumed.  A pause inside a quoted field -- even between CR and LF or
in the middle of a UTF-8 sequence -- yields no partial record.  The scanner is
byte-oriented: every CSV structural byte is below 0x80 while UTF-8
continuation bytes are at least 0x80, so framing can never be confused with a
split multibyte character; field bytes are decoded as UTF-8 only when the
record matures.  Byte-wise feeding, random chunking and merged segments are
therefore observably identical.

The executable acceptance contract is run by run_tests.py against the bundled
fixture generator: segment replay across many seeds, whole/byte/fixed/random/
merged chunkings, every pause offset of the public stream, CR/LF and quote
split points, tail-plus-next-opening-quote bursts, randomized property tests
against the original row arrays and csv.reader, scale readings and a CLI
smoke test.

Typical use:

    parser = CsvStreamParser()
    records = []
    for chunk in incoming_byte_chunks:
        records.extend(parser.feed(chunk))   # only matured rows are returned
    records.extend(parser.close())           # flush a final complete row
"""

from __future__ import annotations

from collections.abc import Iterable, Iterator

__all__ = [
    "CsvStreamParser",
    "parse_records",
    "parse_chunks",
    "iter_records",
]

# Structural bytes (all ASCII; never appear inside a UTF-8 sequence).
CR = 0x0D
LF = 0x0A
QUOTE = 0x22
COMMA = 0x2C

# Scanner states for the current field.
_BEGIN = 0        # first byte of a field (record start or just after a comma)
_UNQUOTED = 1     # accumulating an unquoted field
_QUOTED = 2       # inside an opening quote that has not been closed
_AFTER_QUOTE = 3  # the closing quote was resolved; awaiting delimiter/EOL


class CsvStreamParser:
    """Stateful, chunk-oriented CSV record parser.

    Parameters
    ----------
    encoding:
        Decoding used for completed field bytes (default ``utf-8``).
    errors:
        Unicode decoding error policy (default ``strict``; the supplied
        generator always emits valid UTF-8).
    delimiter, quotechar:
        Single-byte CSV dialect characters.  Defaults match the fixture
        (``,`` and ``"``).
    """

    def __init__(
        self,
        encoding: str = "utf-8",
        errors: str = "strict",
        delimiter: int = COMMA,
        quotechar: int = QUOTE,
    ) -> None:
        self.encoding = encoding
        self.errors = errors
        self.delimiter = delimiter
        self.quotechar = quotechar

        self._state = _BEGIN
        self._fields: list[bytearray] = []  # finalized fields of the record
        self._cur = bytearray()             # field currently accumulating
        self._started = False               # any record byte seen (vs blank line)

        # Two one-byte lookahead ambiguities that may straddle chunk calls.
        self._quote_pending = False  # last byte was quote inside _QUOTED
        self._cr_pending = False     # last byte was CR outside a quoted field
        self._pushback: int | None = None  # byte to reprocess in a new state

        self.records_emitted = 0

    # ------------------------------------------------------------------ feed
    def feed(self, data: bytes | bytearray | memoryview | None) -> list[list[str]]:
        """Consume one arbitrary chunk and return the records that matured.

        The returned list is empty when no record terminator has been fully
        received yet.  Calls with ``b""`` are no-ops.  Returned field arrays
        are freshly decoded ``str`` lists; later feeds do not mutate them.
        """
        if not data:
            return []

        matured: list[list[str]] = []
        pos = 0
        size = len(data)
        while True:
            if self._pushback is not None:
                b = self._pushback
                self._pushback = None
            elif pos < size:
                b = data[pos]  # type: ignore[index]
                pos += 1
            else:
                break
            record = self._step(b)
            if record is not None:
                matured.append(record)
        return matured

    def close(self) -> list[list[str]]:
        """Signal end of the byte stream and flush a final complete record.

        A record whose quoted field is still open when EOF arrives is held
        back (it is an unfinished sample, not a published event).  A final
        record that is complete but lacks the trailing CRLF -- an unquoted
        trailing field, a closed last quote, or a lone trailing CR -- is
        flushed, matching conventional CSV readers.  ``close`` does not alter
        the events already returned by :meth:`feed`.
        """
        if self._quote_pending:
            # The final quote has no following byte: it closes its field.
            self._quote_pending = False
            self._state = _AFTER_QUOTE

        if self._cr_pending:
            # A trailing CR is a lone record terminator at EOF.
            self._cr_pending = False
            return [self._terminate()]

        if self._state == _AFTER_QUOTE:
            return [self._terminate()]

        if self._state == _UNQUOTED:
            if self._started or self._fields:
                return [self._terminate()]
            return []

        if self._state == _BEGIN and self._fields:
            # Input ended right after a delimiter: the last field is empty.
            return [self._terminate()]

        # _QUOTED with no resolved closing quote, or a completely empty stream.
        return []

    # ------------------------------------------------------------- internals
    def _step(self, b: int) -> list[str] | None:
        q = self.quotechar
        d = self.delimiter

        # Resolve a quote whose meaning (doubled escape vs closing quote) was
        # not known until this byte arrived.
        if self._quote_pending:
            self._quote_pending = False
            if b == q:
                # "" inside a quoted field -> one literal quote.
                self._cur.append(q)
                return None
            # The pending quote was the closing quote.  The current byte now
            # has to be interpreted in the post-quote context.
            self._state = _AFTER_QUOTE
            self._pushback = b
            return None

        # Resolve a CR that might be the first half of CRLF.
        if self._cr_pending:
            self._cr_pending = False
            if b == LF:
                return self._terminate()  # CRLF record terminator
            # Bare CR is itself a record terminator; reprocess this byte as
            # the first byte of the next record.
            record = self._terminate()
            self._pushback = b
            return record

        state = self._state

        if state == _BEGIN:
            if b == q:
                self._state = _QUOTED
                self._started = True
                return None
            if b == d:
                # Delimiter at field start terminates an empty field
                # (covers leading and consecutive delimiters).
                self._fields.append(self._cur)
                self._cur = bytearray()
                self._started = True
                return None
            if b == CR:
                self._cr_pending = True
                return None
            if b == LF:
                return self._terminate()
            self._state = _UNQUOTED
            self._started = True
            self._cur.append(b)
            return None

        if state == _UNQUOTED:
            if b == d:
                self._fields.append(self._cur)
                self._cur = bytearray()
                self._state = _BEGIN
                return None
            if b == CR:
                self._cr_pending = True
                return None
            if b == LF:
                return self._terminate()
            self._cur.append(b)
            return None

        if state == _QUOTED:
            if b == q:
                self._quote_pending = True
                return None
            # Every other byte -- commas, CR, LF, UTF-8 bytes -- is content.
            self._cur.append(b)
            return None

        # state == _AFTER_QUOTE
        if b == d:
            self._fields.append(self._cur)
            self._cur = bytearray()
            self._state = _BEGIN
            return None
        if b == CR:
            self._cr_pending = True
            return None
        if b == LF:
            return self._terminate()
        # Lenient CSV behaviour (mirrors csv.reader): characters after a
        # closing quote continue the same field as unquoted content, e.g.
        # `"a"x` -> `ax` and `"a" x` -> `a x`.
        self._cur.append(b)
        self._state = _UNQUOTED
        return None

    def _terminate(self) -> list[str]:
        """Finalize the current record and reset scanner state."""
        if self._state == _BEGIN and not self._started:
            # A line containing only its terminator is a blank record;
            # csv.reader represents it as an empty field array.
            record: list[str] = []
        else:
            self._fields.append(self._cur)
            record = [
                bytes(field).decode(self.encoding, self.errors)
                for field in self._fields
            ]

        self._fields = []
        self._cur = bytearray()
        self._state = _BEGIN
        self._started = False
        self._quote_pending = False
        self._cr_pending = False
        self._pushback = None
        self.records_emitted += 1
        return record


# --------------------------------------------------------------------- API
def parse_records(
    data: bytes | bytearray | memoryview,
    encoding: str = "utf-8",
    errors: str = "strict",
    **dialect: object,
) -> list[list[str]]:
    """Parse a complete in-memory byte stream into a list of field arrays.

    Equivalent to ``CsvStreamParser(...).feed(data) + parser.close()``.
    """
    parser = CsvStreamParser(encoding=encoding, errors=errors, **dialect)  # type: ignore[arg-type]
    return parser.feed(data) + parser.close()


def iter_records(
    chunks: Iterable[bytes | bytearray | memoryview],
    encoding: str = "utf-8",
    errors: str = "strict",
    **dialect: object,
) -> Iterator[list[str]]:
    """Yield records as they mature across an iterable of byte chunks."""
    parser = CsvStreamParser(encoding=encoding, errors=errors, **dialect)  # type: ignore[arg-type]
    for chunk in chunks:
        yield from parser.feed(chunk)
    yield from parser.close()


def parse_chunks(
    chunks: Iterable[bytes | bytearray | memoryview],
    encoding: str = "utf-8",
    errors: str = "strict",
    **dialect: object,
) -> list[list[str]]:
    """Collect all records from an iterable of arbitrarily split chunks."""
    return list(iter_records(chunks, encoding=encoding, errors=errors, **dialect))


# --------------------------------------------------------------------- CLI
def _main(argv: list[str]) -> int:
    import json
    import sys

    path = argv[1] if len(argv) > 1 else None
    if path is None:
        stream = sys.stdin.buffer
        chunks = iter(lambda: stream.read(65536), b"")
        records = parse_chunks(chunks)
    else:
        with open(path, "rb") as handle:
            records = parse_records(handle.read())
    for record in records:
        sys.stdout.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")))
        sys.stdout.write("\n")
    return 0


if __name__ == "__main__":  # pragma: no cover - manual CLI
    raise SystemExit(_main(__import__("sys").argv))
