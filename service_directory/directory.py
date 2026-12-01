"""The service directory: reference resolution, updates and subscriptions."""

from __future__ import annotations

from typing import Callable, Iterable, Mapping

from .errors import (
    ConfigurationError,
    CycleError,
    UnknownAliasError,
    UnknownInstanceError,
    UnknownReferenceError,
)
from .model import (
    AliasRef,
    ChangeEvent,
    EMPTY_MEMBERS,
    Instance,
    InstanceRef,
    MemberList,
    Reference,
    normalize_reference,
)

SubscriptionToken = int
Callback = Callable[[ChangeEvent], object]


class ServiceDirectory:
    """A directory of service aliases.

    An alias maps to an ordered list of references.  A reference is either an
    :class:`InstanceRef` (a real service, identified by its stable identity)
    or an :class:`AliasRef` (another alias).  Resolving an alias yields the
    union of all instances reachable transitively, deduplicated by identity:

    * the same identity reachable through two paths appears once;
    * the result is ordered by the first time each identity is encountered
      in a depth-first walk of the alias's references, so it is stable and
      independent of hash ordering.

    Configuration updates are atomic.  An update that references something
    unknown, or that would close a cycle through alias references, is
    rejected as a whole; the previously committed graph stays in force for
    every subsequent query and notification.
    """

    def __init__(
        self,
        aliases: Mapping[str, Iterable[Reference | Instance]] | None = None,
    ) -> None:
        self._aliases: dict[str, tuple[Reference, ...]] = {}
        self._members: dict[str, MemberList] = {}
        self._instances: dict[str, Instance] = {}

        self._next_token: SubscriptionToken = 0
        self._subscriptions: dict[SubscriptionToken, tuple[str, Callback | None]] = {}
        self._queues: dict[SubscriptionToken, list[ChangeEvent]] = {}
        self.callback_errors: list[tuple[SubscriptionToken, Exception]] = []

        if aliases:
            candidate, discovered = self._build_alias_table(aliases)
            self._commit(candidate, discovered, notify=False)

    # ------------------------------------------------------------------
    # Query API
    # ------------------------------------------------------------------

    @property
    def alias_names(self) -> tuple[str, ...]:
        return tuple(self._aliases)

    def has_alias(self, alias: str) -> bool:
        return alias in self._aliases

    def references(self, alias: str) -> tuple[Reference, ...]:
        """Return the configured references of ``alias`` in order."""
        if alias not in self._aliases:
            raise UnknownAliasError(alias)
        return self._aliases[alias]

    def resolve(self, alias: str) -> MemberList:
        """Resolve an alias to its deduplicated list of final members.

        The returned :class:`MemberList` is a tuple subclass and compares
        equal to a tuple of the same instances.  While membership is unchanged
        the *identical* list object is returned across calls and updates, so a
        previously obtained list can be kept and treated as current.
        """
        if alias not in self._members:
            raise UnknownAliasError(alias)
        return self._members[alias]

    def members(self, alias: str) -> MemberList:
        """Alias for :meth:`resolve`."""
        return self.resolve(alias)

    def identities(self, alias: str) -> tuple[str, ...]:
        """Resolve an alias and return just the instance identities."""
        return self.resolve(alias).identities

    def instances(self) -> tuple[Instance, ...]:
        """All known real instances, ordered by identity."""
        return tuple(self._instances[key] for key in sorted(self._instances))

    # ------------------------------------------------------------------
    # Update API
    # ------------------------------------------------------------------

    def set_aliases(
        self, aliases: Mapping[str, Iterable[Reference | Instance]]
    ) -> dict[str, ChangeEvent]:
        """Reconfigure the whole alias graph atomically.

        Returns the notification events keyed by alias.  Aliases whose final
        membership did not change produce no event, and no callback is
        invoked for them.  Raises :class:`CycleError`,
        :class:`UnknownReferenceError` or :class:`ConfigurationError` and
        leaves the committed graph untouched when the update is invalid.
        """
        candidate, discovered = self._build_alias_table(aliases)
        return self._commit(candidate, discovered, notify=True)

    def set_references(
        self, alias: str, references: Iterable[Reference | Instance]
    ) -> dict[str, ChangeEvent]:
        """Replace the references of a single alias, atomically.

        Creating a brand-new alias is allowed; it simply starts out with an
        empty previous membership.
        """
        aliases = {name: list(refs) for name, refs in self._aliases.items()}
        aliases[alias] = list(references)
        return self.set_aliases(aliases)

    def remove_reference(
        self,
        alias: str,
        reference: Reference | Instance,
        *,
        first_only: bool = True,
    ) -> dict[str, ChangeEvent]:
        """Drop one reference from an alias.

        Despite the plural form, this is expressed as one update: the whole
        graph is recomputed and subscribers only hear about instances whose
        final membership actually changed.  An instance that still has
        another path into the alias is therefore not reported as removed.
        """
        if alias not in self._aliases:
            raise UnknownAliasError(alias)
        refs = [normalize_reference(ref) for ref in self._aliases[alias]]
        wanted = normalize_reference(reference)
        if wanted not in refs:
            raise UnknownReferenceError(alias, wanted)
        remaining = list(refs)
        if first_only:
            del remaining[remaining.index(wanted)]
        else:
            remaining = [ref for ref in remaining if ref != wanted]
        return self.set_references(alias, remaining)

    def remove_alias(self, alias: str, *, cascade: bool = True) -> dict[str, ChangeEvent]:
        """Delete an alias.

        By default references pointing at it are dropped as part of the same
        atomic update (``cascade=True``), so upper aliases keep resolving
        without dangling references.  With ``cascade=False`` the deletion is
        rejected if anything still references the alias.

        Subscribers of the deleted alias receive one final removal event if
        it had members; subscribers of any alias that could reach it hear
        about instances that became unreachable through that path only.
        """
        if alias not in self._aliases:
            raise UnknownAliasError(alias)
        aliases: dict[str, list[Reference]] = {}
        for name, refs in self._aliases.items():
            if name == alias or not cascade:
                aliases[name] = list(refs)
                continue
            aliases[name] = [
                ref
                for ref in refs
                if not (isinstance(ref, AliasRef) and ref.name == alias)
            ]
        aliases.pop(alias, None)
        return self.set_aliases(aliases)

    def register_instance(self, instance: Instance) -> None:
        """Record a real instance without exposing it through an alias."""
        self._instances[instance.identity] = instance

    def remove_instance(self, identity: str) -> None:
        """Forget an instance that is not referenced by any alias."""
        if identity in self._instances:
            del self._instances[identity]
            return
        raise UnknownInstanceError(identity)

    # ------------------------------------------------------------------
    # Subscription API
    # ------------------------------------------------------------------

    def subscribe(self, alias: str) -> SubscriptionToken:
        """Observe the final membership of ``alias``.

        Returns a token used with :meth:`pop_events` / :meth:`unsubscribe`.
        """
        if alias not in self._aliases:
            raise UnknownAliasError(alias)
        return self._add_subscription(alias, None)

    def watch(self, alias: str, callback: Callback) -> SubscriptionToken:
        """Subscribe a callable invoked with a :class:`ChangeEvent`.

        The callback only runs for changes to the *final* membership of
        ``alias``; it is never invoked with an empty event.  Callbacks are
        invoked after the new configuration has been committed, so a
        callback may safely query the directory and will observe the new
        graph.  An exception raised by a callback is recorded but does not
        undo the update or prevent other subscribers from running.
        """
        if not callable(callback):
            raise TypeError("callback must be callable")
        if alias not in self._aliases:
            raise UnknownAliasError(alias)
        return self._add_subscription(alias, callback)

    def pop_events(self, token: SubscriptionToken) -> tuple[ChangeEvent, ...]:
        """Drain the queued events of a plain subscription token."""
        queue = self._queues.get(token)
        if queue is None:
            raise KeyError(f"not a plain subscription token: {token!r}")
        drained = tuple(queue)
        queue.clear()
        return drained

    def unsubscribe(self, token: SubscriptionToken) -> None:
        self._subscriptions.pop(token, None)
        self._queues.pop(token, None)

    def _add_subscription(
        self, alias: str, callback: Callback | None
    ) -> SubscriptionToken:
        token = self._next_token
        self._next_token += 1
        self._subscriptions[token] = (alias, callback)
        if callback is None:
            queue: list[ChangeEvent] = []
            self._queues[token] = queue
        return token

    # ------------------------------------------------------------------
    # Internals
    # ------------------------------------------------------------------

    @staticmethod
    def _build_alias_table(
        aliases: Mapping[str, Iterable[Reference | Instance]],
    ) -> tuple[dict[str, tuple[Reference, ...]], dict[str, Instance]]:
        """Normalise and validate a candidate graph without committing it."""
        table: dict[str, tuple[Reference, ...]] = {}
        discovered: dict[str, Instance] = {}

        for name, refs in aliases.items():
            if not isinstance(name, str) or not name:
                raise ConfigurationError(
                    f"alias names must be non-empty strings, got {name!r}"
                )
            normalised: list[Reference] = []
            for raw in refs:
                if isinstance(raw, Instance):
                    discovered[raw.identity] = raw
                    normalised.append(InstanceRef(raw.identity))
                else:
                    normalised.append(normalize_reference(raw))
            table[name] = tuple(normalised)

        known_aliases = set(table)
        for name, refs in table.items():
            for ref in refs:
                if isinstance(ref, AliasRef) and ref.name not in known_aliases:
                    raise UnknownReferenceError(name, ref)

        ServiceDirectory._assert_acyclic(table)
        return table, discovered

    @staticmethod
    def _assert_acyclic(table: Mapping[str, tuple[Reference, ...]]) -> None:
        """Reject graphs containing a cycle through alias references.

        Iterative depth-first search, so arbitrarily long alias chains cannot
        exhaust the interpreter stack.  Grey nodes are exactly the nodes on
        the current DFS path, which makes the reported chain the real
        reference chain closing the cycle, e.g.
        ``orders -> payments -> refunds -> orders``.
        """
        WHITE, GREY, BLACK = 0, 1, 2
        colour: dict[str, int] = {}

        for root in table:
            if colour.get(root, WHITE) != WHITE:
                continue
            colour[root] = GREY
            path: list[str] = [root]
            cursor: list[int] = [0]
            while path:
                node = path[-1]
                index = cursor[-1]
                refs = table[node]
                if index >= len(refs):
                    colour[node] = BLACK
                    path.pop()
                    cursor.pop()
                    continue
                cursor[-1] = index + 1
                ref = refs[index]
                if not isinstance(ref, AliasRef):
                    continue
                target = ref.name
                state = colour.get(target, WHITE)
                if state == GREY:
                    chain = path[path.index(target) :] + [target]
                    raise CycleError(tuple(chain))
                if state == WHITE:
                    colour[target] = GREY
                    path.append(target)
                    cursor.append(0)

    def _commit(
        self,
        candidate: dict[str, tuple[Reference, ...]],
        discovered: dict[str, Instance],
        *,
        notify: bool,
    ) -> dict[str, ChangeEvent]:
        merged_instances = dict(self._instances)
        for identity, instance in discovered.items():
            merged_instances[identity] = instance
        for alias, refs in candidate.items():
            for ref in refs:
                if not isinstance(ref, InstanceRef):
                    continue
                merged_instances.setdefault(ref.identity, Instance(ref.identity))

        new_members = self._compute_members(
            candidate, merged_instances, self._members
        )

        events: dict[str, ChangeEvent] = {}
        if notify:
            for alias in candidate:
                previous = self._members.get(alias, EMPTY_MEMBERS)
                current = new_members[alias]
                if current is previous:
                    continue
                event = _diff(alias, previous, current)
                if event is not None:
                    events[alias] = event
            # Aliases that disappeared completely still notify their
            # subscribers once, if they had members.
            for alias, previous in self._members.items():
                if alias in candidate or not previous:
                    continue
                events[alias] = _diff(alias, previous, EMPTY_MEMBERS)

        # Commit atomically: from here on every query sees the new graph.
        self._aliases = candidate
        self._members = new_members
        self._instances = merged_instances

        if notify and events:
            self._dispatch(events)

        return events

    @staticmethod
    def _compute_members(
        table: Mapping[str, tuple[Reference, ...]],
        instances: Mapping[str, Instance],
        old_members: Mapping[str, MemberList],
    ) -> dict[str, MemberList]:
        """Compute final membership for every alias of a validated DAG.

        Membership itself is deduplicated by identity: a depth-first walk of
        the references emits each identity the first time it is reached, so
        the same instance entering through two paths is listed once.  The
        walk is iterative, so alias chains of any length are safe.

        When an alias's member *set* is unchanged, the previous
        :class:`MemberList` object is reused, order included.  A batch that
        rewires paths without changing membership therefore leaves
        subscribers holding a list that is still current.
        """
        members: dict[str, MemberList] = {}
        for alias in table:
            wanted = ServiceDirectory._first_encounter_order(table, alias)
            previous = old_members.get(alias)
            if previous is not None and set(previous.identities) == set(wanted):
                members[alias] = previous
            elif not wanted:
                members[alias] = EMPTY_MEMBERS
            else:
                members[alias] = MemberList(
                    instances[identity] for identity in wanted
                )
        return members

    @staticmethod
    def _first_encounter_order(
        table: Mapping[str, tuple[Reference, ...]], alias: str
    ) -> tuple[str, ...]:
        """Identities in depth-first first-encounter order."""
        seen: dict[str, None] = {}
        expanded: set[str] = {alias}
        stack = [iter(table[alias])]
        while stack:
            for ref in stack[-1]:
                if isinstance(ref, AliasRef):
                    if ref.name not in expanded:
                        expanded.add(ref.name)
                        stack.append(iter(table[ref.name]))
                        break
                else:
                    seen.setdefault(ref.identity, None)
            else:
                stack.pop()
        return tuple(seen)

    def _dispatch(self, events: Mapping[str, ChangeEvent]) -> None:
        for alias, event in events.items():
            for token, (watched, callback) in list(self._subscriptions.items()):
                if watched != alias:
                    continue
                if callback is not None:
                    try:
                        callback(event)
                    except Exception as error:  # noqa: BLE001 - see below
                        # A subscriber failing must not roll back a
                        # committed update.  Keep it observable instead.
                        self.callback_errors.append((token, error))
                    continue
                queue = self._queues.get(token)
                if queue is not None:
                    queue.append(event)


def _diff(
    alias: str, previous: MemberList, current: MemberList
) -> ChangeEvent | None:
    """Build a change event, or ``None`` when membership is identical."""
    if previous is current:
        return None
    previous_ids = previous.identities
    current_ids = current.identities
    if set(previous_ids) == set(current_ids):
        return None
    added = MemberList(
        item for item in current if item.identity not in previous_ids
    )
    removed = MemberList(
        item for item in previous if item.identity not in current_ids
    )
    return ChangeEvent(
        alias=alias,
        added=added,
        removed=removed,
        members=current,
        previous=previous,
    )
