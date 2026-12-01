"""Exception hierarchy for the configuration center."""

from __future__ import annotations


class ConfigCenterError(Exception):
    """Base class for every error raised by this package."""


class ValidationError(ConfigCenterError):
    """Invalid input supplied by a caller."""


class InvalidValueError(ValidationError):
    """A configuration value is not JSON-compatible."""


class InvalidMutationError(ValidationError):
    """A mutation does not match its scope (for example, a group without a name)."""


class InstanceNotFoundError(ValidationError):
    """No instance with the requested id exists in the directory."""


class InstanceExistsError(ValidationError):
    """An instance with the requested id already exists in the directory."""


class PreviewNotFoundError(ConfigCenterError):
    """No preview with the requested id exists."""


class PreviewStateError(ConfigCenterError):
    """A preview exists but its state does not permit this action."""


class InvalidCredentialError(ConfigCenterError):
    """A credential failed signature, binding or expiry verification."""


class CredentialStateError(ConfigCenterError):
    """A credential exists but is not in a state that permits this action."""


class CredentialConsumedError(CredentialStateError):
    """A one-shot credential has already been used by a publish attempt."""
