"""Version numbers and dependency version ranges.

A version is a dotted numeric release, e.g. ``1``, ``1.2`` or ``1.2.3``,
optionally followed by a ``-prerelease`` suffix.  Per semantic-versioning
conventions, a pre-release (``1.0.0-rc1``) sorts below the final release
(``1.0.0``).

A range is a comma separated intersection of constraints:

    >=1.0.0,<2.0.0
    ==1.4.2
    !=1.2.0,>=1.0.0
    *            # any version

Supported operators: ``==`` (also bare version or ``=``), ``!=``, ``>``,
``>=``, ``<``, ``<=``.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from functools import total_ordering
from typing import Final

from .errors import VersionError

_VERSION_RE: Final = re.compile(r"^[0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$")
_OPERATORS: Final = ("==", ">=", "<=", "!=", ">", "<", "=")


@total_ordering
@dataclass(frozen=True)
class Version:
    """An immutable, comparable service version."""

    release: tuple[int, ...]
    prerelease: str | None = None

    @classmethod
    def parse(cls, text: str) -> "Version":
        if not isinstance(text, str):
            raise VersionError(f"version must be a string, got {type(text).__name__}")
        text = text.strip()
        if not _VERSION_RE.match(text):
            raise VersionError(f"invalid version: {text!r}")
        release_part, _, pre_part = text.partition("-")
        release = tuple(int(part) for part in release_part.split("."))
        return cls(release, pre_part or None)

    def _padded(self, other: "Version") -> tuple[tuple[int, ...], tuple[int, ...]]:
        width = max(len(self.release), len(other.release))
        return (
            self.release + (0,) * (width - len(self.release)),
            other.release + (0,) * (width - len(other.release)),
        )

    def _canonical(self) -> tuple[int, ...]:
        release = self.release
        while len(release) > 1 and release[-1] == 0:
            release = release[:-1]
        return release

    def __eq__(self, other: object) -> bool:
        if not isinstance(other, Version):
            return NotImplemented
        return self._canonical() == other._canonical() and self.prerelease == other.prerelease

    def __lt__(self, other: "Version") -> bool:
        if not isinstance(other, Version):
            return NotImplemented
        left, right = self._padded(other)
        if left != right:
            return left < right
        if self.prerelease == other.prerelease:
            return False
        # Same release: a version without prerelease is the greater one.
        if self.prerelease is None:
            return False
        if other.prerelease is None:
            return True
        return self.prerelease < other.prerelease

    def __hash__(self) -> int:
        return hash((self._canonical(), self.prerelease))

    def __str__(self) -> str:
        base = ".".join(str(part) for part in self.release)
        return f"{base}-{self.prerelease}" if self.prerelease else base


@dataclass(frozen=True)
class Constraint:
    """A single operator/version bound, e.g. ``>=1.2.0``."""

    operator: str
    version: Version

    @classmethod
    def parse(cls, text: str) -> "Constraint":
        text = text.strip()
        for operator in _OPERATORS:
            if text.startswith(operator):
                return cls(
                    "==" if operator == "=" else operator,
                    Version.parse(text[len(operator) :]),
                )
        # A bare version is shorthand for an exact match.
        return cls("==", Version.parse(text))

    def matches(self, version: Version) -> bool:
        if self.operator == "==":
            return version == self.version
        if self.operator == "!=":
            return version != self.version
        if self.operator == ">":
            return version > self.version
        if self.operator == "<":
            return version < self.version
        if self.operator == ">=":
            return version >= self.version
        if self.operator == "<=":
            return version <= self.version
        raise VersionError(f"unknown operator: {self.operator!r}")  # pragma: no cover

    def __str__(self) -> str:
        return f"{self.operator}{self.version}"


@dataclass(frozen=True)
class VersionRange:
    """Intersection of constraints; an empty tuple means *any* version."""

    constraints: tuple[Constraint, ...] = ()

    @classmethod
    def parse(cls, spec: "str | VersionRange | None") -> "VersionRange":
        if isinstance(spec, VersionRange):
            return spec
        if spec is None:
            return cls(())
        if not isinstance(spec, str):
            raise VersionError(f"version range must be a string, got {type(spec).__name__}")
        spec = spec.strip()
        if not spec or spec == "*":
            return cls(())
        return cls(tuple(Constraint.parse(part) for part in spec.split(",") if part.strip()))

    @classmethod
    def any(cls) -> "VersionRange":
        return cls(())

    def matches(self, version: Version) -> bool:
        return all(constraint.matches(version) for constraint in self.constraints)

    def is_empty(self) -> bool:
        """Return True if the intersection of bounds can contain no version."""
        if not self.constraints:
            return False
        equals = [c.version for c in self.constraints if c.operator == "=="]
        if equals:
            first = equals[0]
            if any(version != first for version in equals[1:]):
                return True
            return not self.matches(first)

        lower: Version | None = None
        lower_inclusive = True
        upper: Version | None = None
        upper_inclusive = True
        for constraint in self.constraints:
            op, target = constraint.operator, constraint.version
            if op == ">=" and (lower is None or target > lower or (target == lower and not lower_inclusive)):
                lower, lower_inclusive = target, True
            elif op == ">" and (lower is None or target >= lower):
                lower, lower_inclusive = target, False
            elif op == "<=" and (upper is None or target < upper or (target == upper and not upper_inclusive)):
                upper, upper_inclusive = target, True
            elif op == "<" and (upper is None or target <= upper):
                upper, upper_inclusive = target, False
        if lower is not None and upper is not None:
            if lower > upper:
                return True
            if lower == upper and not (lower_inclusive and upper_inclusive):
                return True
        return False

    def __str__(self) -> str:
        if not self.constraints:
            return "*"
        return ",".join(str(constraint) for constraint in self.constraints)
