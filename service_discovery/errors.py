"""Exception hierarchy for the discovery/cache package."""

from __future__ import annotations


class DiscoveryError(Exception):
    """Base class for all errors raised by this package."""


class ParseError(DiscoveryError):
    """A shard response or directory payload is malformed or inconsistent."""


class ShardError(DiscoveryError):
    """A shard call could not produce a usable response."""


class ShardTimeout(ShardError):
    """The shard did not answer before the query deadline."""


class ShardUnavailable(ShardError):
    """The shard is unreachable, refusing the call, or otherwise unavailable."""


class ShardProtocolError(ShardError):
    """The shard answered but its payload could not be parsed."""
