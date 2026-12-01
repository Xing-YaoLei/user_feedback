"""Observer contracts and a small synchronous event hub.

Observers implement :meth:`RemovalObserver.on_instances_removed`; plain
callables ``(event: RemovalEvent) -> None`` are accepted too.  The package ships
a :class:`RecordingObserver` for repeatable local assertions.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any, Protocol, runtime_checkable

from .model import RemovalEvent


@runtime_checkable
class RemovalObserver(Protocol):
    """Implemented by anything interested in instance removals."""

    def on_instances_removed(self, event: RemovalEvent) -> None: ...


RemovalCallback = Callable[[RemovalEvent], None]


class CallableObserver:
    """Adapter turning a plain callback into a :class:`RemovalObserver`."""

    def __init__(self, callback: RemovalCallback):
        if not callable(callback):
            raise TypeError("观察者必须是对象或可调用对象")
        self._callback = callback

    def on_instances_removed(self, event: RemovalEvent) -> None:
        self._callback(event)

    def __repr__(self) -> str:
        return f"CallableObserver({self._callback!r})"


class RecordingObserver:
    """Collects every published removal event for tests and demos."""

    def __init__(self) -> None:
        self.events: list[RemovalEvent] = []

    def on_instances_removed(self, event: RemovalEvent) -> None:
        self.events.append(event)

    @property
    def identities(self) -> list[Any]:
        """All removed identities across all observed events, in order."""
        identities: list[Any] = []
        for event in self.events:
            identities.extend(event.identities)
        return identities

    def reset(self) -> None:
        self.events.clear()


class ObserverHub:
    """Minimal fan-out hub with subscribe / unsubscribe."""

    def __init__(self) -> None:
        self._observers: list[Any] = []

    def subscribe(self, observer: RemovalObserver | RemovalCallback) -> Any:
        if hasattr(observer, "on_instances_removed"):
            target = observer
        elif callable(observer):
            target = CallableObserver(observer)
        else:
            raise TypeError("观察者必须实现 on_instances_removed 或可调用")
        self._observers.append(target)
        return target

    def unsubscribe(self, observer: Any) -> bool:
        """Remove an observer (or the wrapped callback adapter)."""
        for index, candidate in enumerate(list(self._observers)):
            if candidate is observer or getattr(candidate, "_callback", None) is observer:
                del self._observers[index]
                return True
        return False

    def publish(self, event: RemovalEvent) -> None:
        for observer in list(self._observers):
            observer.on_instances_removed(event)

    def __len__(self) -> int:
        return len(self._observers)
