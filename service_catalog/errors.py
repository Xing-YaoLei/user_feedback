"""Exception hierarchy for the delegated service catalog.

All catalog errors derive from :class:`CatalogError` so callers can catch the
whole family with one ``except CatalogError`` while still being able to react
to a specific failure (out-of-scope delegation, revoked chain node, ...).
"""

from __future__ import annotations


class CatalogError(Exception):
    """Base class for every error raised by :mod:`service_catalog`."""


# ---------------------------------------------------------------------------
# Delegation / authorization errors
# ---------------------------------------------------------------------------

class DelegationError(CatalogError):
    """Base class for delegation (authorization chain) problems."""


class DelegationNotFound(DelegationError):
    """A referenced delegation instance does not exist in the catalog."""

    def __init__(self, delegation_id: str):
        self.delegation_id = delegation_id
        super().__init__(f"委托登记实例不存在: {delegation_id!r}")


class DelegationRevoked(DelegationError):
    """A delegation (or one of its chain ancestors) has been revoked."""

    def __init__(self, delegation_id: str, reason: str | None = None):
        self.delegation_id = delegation_id
        self.reason = reason
        detail = f"（原因: {reason}）" if reason else ""
        super().__init__(f"委托已撤销，不能继续用于登记或转委托: {delegation_id!r}{detail}")


class DelegationExpired(DelegationError):
    """A delegation is outside its own validity window at the requested time."""

    def __init__(self, delegation_id: str):
        self.delegation_id = delegation_id
        super().__init__(f"委托已过有效期: {delegation_id!r}")


# ---------------------------------------------------------------------------
# Scope errors
# ---------------------------------------------------------------------------

class ScopeViolation(CatalogError):
    """A requested prefix or validity window escapes the approved chain.

    This is the core rule of CODE-231: *delegated registration can only take
    effect inside the approved service scope*.
    """

    def __init__(
        self,
        message: str,
        *,
        kind: str = "scope",
        requested: object | None = None,
        allowed: object | None = None,
    ):
        self.kind = kind
        self.requested = requested
        self.allowed = allowed
        super().__init__(message)


class PrefixOutOfScope(ScopeViolation):
    """The requested service prefix is not contained in the allowed prefix."""

    def __init__(self, requested: str, allowed: str, *, chain: str | None = None):
        self.requested_prefix = requested
        self.allowed_prefix = allowed
        chain_hint = f"；整条链: {chain}" if chain else ""
        super().__init__(
            f"服务前缀 {requested!r} 不在获准前缀 {allowed!r} 范围内{chain_hint}",
            kind="prefix",
            requested=requested,
            allowed=allowed,
        )


class ValidityOutOfScope(ScopeViolation):
    """The requested validity window is not inside the allowed window."""

    def __init__(self, requested: str, allowed: str):
        self.requested_window = requested
        self.allowed_window = allowed
        super().__init__(
            f"有效期 {requested} 超出获准有效期 {allowed}",
            kind="validity",
            requested=requested,
            allowed=allowed,
        )


class InvalidInterval(CatalogError):
    """A validity interval is malformed (start is not before end)."""


# ---------------------------------------------------------------------------
# Registration errors
# ---------------------------------------------------------------------------

class RegistrationError(CatalogError):
    """Base class for service-instance registration problems."""


class RegistrationNotFound(RegistrationError):
    """A referenced registration instance does not exist."""

    def __init__(self, registration_id: str):
        self.registration_id = registration_id
        super().__init__(f"服务实例不存在: {registration_id!r}")


class DuplicateRegistration(RegistrationError):
    """An explicit instance id is already in use."""

    def __init__(self, registration_id: str):
        self.registration_id = registration_id
        super().__init__(f"服务实例 ID 已存在: {registration_id!r}")
