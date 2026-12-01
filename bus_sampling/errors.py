"""Errors raised by the bus-side sampling module."""


class SamplingError(ValueError):
    """Base class for all sampling-related failures."""


class QuotaError(SamplingError):
    """Reserved seats do not fit the total capacity."""


class UnknownCategoryError(SamplingError):
    """An event arrived for a category the strict subscription does not know."""


class WindowClosedError(SamplingError):
    """An event was reported to a window that is already sealed."""


class UnknownWindowError(SamplingError, KeyError):
    """A window name was used before that window was opened."""


class ConflictingReportError(SamplingError):
    """A repeated report re-used an event id with a different category or identity."""
