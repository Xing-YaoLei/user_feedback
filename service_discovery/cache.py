"""Negative-result cache with TTL and evidence-correspondence reuse.

The cache does **not** key a bare ``(scope, version) -> empty`` boolean. Instead
every stored :class:`EmptyCertificate` records the per-shard evidence pieces that
were validated together: for one query scope at one directory version, *every*
relevant shard returned an explicit empty answer at that same version.

Reuse rule (see :meth:`NegativeResultCache.find`):

* a certificate is only used while unexpired;
* a current coverage fragment ``(shard_id, range)`` may be answered from cache
  only when the certificate contains a piece with the **same shard identity**
  whose range covers the fragment.

After a rebalance that moves a range to a different shard, there is no
corresponding piece for the new shard and the fragment is fetched fresh. After a
scope change, only the overlap with previously certified ranges is reused; the
rest is queried.
"""

from __future__ import annotations

from dataclasses import dataclass

from .clock import Clock, SystemClock
from .directory import CoveragePiece
from .ranges import KeyRange


@dataclass(frozen=True)
class PieceEvidence:
    """One shard's validated empty observation inside a certificate."""

    shard_id: str
    range: KeyRange
    dir_version: int
    observed_at: float


@dataclass(frozen=True)
class EmptyCertificate:
    """Proof that ``scope`` was fully confirmed empty at ``dir_version``."""

    scope: KeyRange
    dir_version: int
    pieces: tuple[PieceEvidence, ...]
    created_at: float
    expires_at: float

    def is_fresh(self, now: float) -> bool:
        return now < self.expires_at


@dataclass(frozen=True)
class CachedFragment:
    """A sub-range of a requested piece covered by cached evidence."""

    shard_id: str
    requested_range: KeyRange
    covered_range: KeyRange
    evidence: PieceEvidence
    certificate: EmptyCertificate


@dataclass
class CacheStats:
    range_lookups: int = 0
    covered_lookups: int = 0
    certificates_written: int = 0
    certificates_purged: int = 0


class NegativeResultCache:
    """TTL cache of fully-validated empty certificates."""

    def __init__(self, clock: Clock | None = None, ttl: float = 30.0) -> None:
        if ttl <= 0:
            raise ValueError("cache ttl must be positive")
        self.clock: Clock = clock or SystemClock()
        self.ttl = float(ttl)
        self._certificates: list[EmptyCertificate] = []
        self.stats = CacheStats()

    def now(self) -> float:
        return self.clock.now()

    def add_certificate(self, certificate: EmptyCertificate) -> None:
        self._certificates.append(certificate)
        self.stats.certificates_written += 1

    def remember_empty_query(
        self,
        scope: KeyRange,
        directory_version: int,
        pieces: "tuple[CoveragePiece, ...] | list[CoveragePiece]",
        now: float | None = None,
        ttl: float | None = None,
    ) -> EmptyCertificate:
        """Create and store a certificate from a fully-qualified empty query."""
        current = self.now() if now is None else now
        lifetime = self.ttl if ttl is None else float(ttl)
        if lifetime <= 0:
            raise ValueError("cache ttl must be positive")
        certificate = EmptyCertificate(
            scope=scope,
            dir_version=directory_version,
            pieces=tuple(
                PieceEvidence(
                    shard_id=piece.shard_id,
                    range=piece.range,
                    dir_version=directory_version,
                    observed_at=current,
                )
                for piece in pieces
            ),
            created_at=current,
            expires_at=current + lifetime,
        )
        self.add_certificate(certificate)
        return certificate

    def purge_expired(self, now: float | None = None) -> int:
        """Drop expired certificates; return the number removed."""
        current = self.now() if now is None else now
        alive = [cert for cert in self._certificates if cert.is_fresh(current)]
        removed = len(self._certificates) - len(alive)
        if removed:
            self._certificates = alive
            self.stats.certificates_purged += removed
        return removed

    def find(
        self,
        shard_id: str,
        range: KeyRange,
        now: float | None = None,
    ) -> tuple[CachedFragment, ...]:
        """Return cached fragments of ``range`` attributable to ``shard_id``.

        Only fresh certificates and pieces with the same shard identity count.
        Each result's ``covered_range`` is the intersection with the certified
        piece range; callers subtract the union to find the residual that must
        be queried live.
        """
        current = self.now() if now is None else now
        self.stats.range_lookups += 1
        self.purge_expired(current)

        fragments: list[CachedFragment] = []
        for certificate in self._certificates:
            if not certificate.is_fresh(current):
                continue
            for evidence in certificate.pieces:
                if evidence.shard_id != shard_id:
                    continue
                covered = range.intersect(evidence.range)
                if covered is not None:
                    fragments.append(
                        CachedFragment(
                            shard_id=shard_id,
                            requested_range=range,
                            covered_range=covered,
                            evidence=evidence,
                            certificate=certificate,
                        )
                    )
        if fragments:
            self.stats.covered_lookups += 1
        return tuple(fragments)

    def certificates(self) -> tuple[EmptyCertificate, ...]:
        return tuple(self._certificates)

    def clear(self) -> None:
        self._certificates.clear()

    def __len__(self) -> int:
        return len(self._certificates)
