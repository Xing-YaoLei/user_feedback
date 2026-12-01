"""The delegated service catalog facade.

Usage overview::

    clock = FakeClock("2026-06-01T09:00:00Z")
    catalog = ServiceCatalog(clock=clock, id_generator=SequentialIdGenerator())
    catalog.add_observer(RecordingObserver())

    # 1) 目录把前缀分给团队（链的根授权层）
    team_grant = catalog.assign_prefix(
        "payments-team", "pay.",
        valid_from="2026-01-01T00:00:00Z", valid_until="2026-12-31T23:59:59Z",
    )

    # 2) 团队把更小的范围委托给值守小组
    oncall_grant = catalog.delegate(
        team_grant, "pay-oncall", "pay.refund.",
        valid_from="2026-01-01T00:00:00Z", valid_until="2026-09-30T23:59:59Z",
    )

    # 3) 值守小组按“委托实例”登记服务实例
    instance = catalog.register(
        oncall_grant, "refund-service", "https://refund.example.internal:8443",
    )

    # 4) 继续缩小范围转委托
    squad_grant = catalog.sub_delegate(
        oncall_grant, "refund-retry-squad", "pay.refund.retry.", ...
    )

    # 5) 查询可调用端点 / 撤销中间层级联失效 / 观察者拿到被移除身份
    endpoints = catalog.discover(prefix="pay.refund.")
    event = catalog.revoke_delegation(oncall_grant)
    event.identities          # -> 实际被移除的 InstanceIdentity 元组
"""

from __future__ import annotations

import threading
from datetime import datetime
from typing import Any

from .clock import Clock, SystemClock, as_datetime
from .errors import (
    CatalogError,
    DelegationExpired,
    DelegationNotFound,
    DelegationRevoked,
    DuplicateRegistration,
    InvalidInterval,
    PrefixOutOfScope,
    RegistrationNotFound,
    ValidityOutOfScope,
)
from .ids import IdGenerator, UuidIdGenerator
from .model import (
    CallableEndpoint,
    Delegation,
    GrantStatus,
    Registration,
    RegistrationStatus,
    RemovalEvent,
    RemovalReason,
    RemovedInstance,
)
from .observer import ObserverHub, RemovalCallback, RemovalObserver
from .repository import CatalogRepository, InMemoryRepository
from .scope import Prefix, TimeWindow, intersect_windows, requested_window_within

#: Principal that owns the whole catalog and hands out root prefix allocations.
ROOT_PRINCIPAL = "catalog-root"

DelegationRef = str | Delegation
RegistrationRef = str | Registration


class ServiceCatalog:
    """In-memory (adapter-backed) catalog with delegation-chain semantics."""

    def __init__(
        self,
        *,
        clock: Clock | None = None,
        repository: CatalogRepository | None = None,
        id_generator: IdGenerator | None = None,
        observers: list[RemovalObserver | RemovalCallback] | None = None,
    ) -> None:
        self._clock: Clock = clock or SystemClock()
        self._repo: CatalogRepository = repository or InMemoryRepository()
        self._ids: IdGenerator = id_generator or UuidIdGenerator()
        self._hub = ObserverHub()
        self._events: list[RemovalEvent] = []
        self._lock = threading.RLock()
        for observer in observers or []:
            self._hub.subscribe(observer)

    # ------------------------------------------------------------------ #
    # Infrastructure: clock, observers, event log
    # ------------------------------------------------------------------ #

    @property
    def clock(self) -> Clock:
        return self._clock

    def now(self) -> datetime:
        return self._clock.now()

    def add_observer(self, observer: RemovalObserver | RemovalCallback) -> Any:
        """Subscribe an observer object or a ``callback(event)`` callable."""
        with self._lock:
            return self._hub.subscribe(observer)

    #: Alias for :meth:`add_observer`.
    subscribe = add_observer

    def remove_observer(self, observer: Any) -> bool:
        with self._lock:
            return self._hub.unsubscribe(observer)

    @property
    def removal_events(self) -> tuple[RemovalEvent, ...]:
        """All removal events produced by this catalog, in operation order."""
        with self._lock:
            return tuple(self._events)

    # ------------------------------------------------------------------ #
    # Delegation chain: root allocation, delegation and sub-delegation
    # ------------------------------------------------------------------ #

    def grant_delegation(
        self,
        delegatee: str,
        prefix: str | Prefix,
        *,
        delegator: str | None = None,
        parent: DelegationRef | None = None,
        valid_from: datetime | str | None = None,
        valid_until: datetime | str | None = None,
        now: datetime | str | None = None,
    ) -> Delegation:
        """Create a delegation instance.

        * With ``parent=None`` this is a root prefix allocation from
          :data:`ROOT_PRINCIPAL` to a team (the first chain layer).
        * With ``parent`` set it is a narrowed delegation carved out of an
          existing delegation instance.  The new prefix and validity window
          must be contained in **every** layer of the parent chain.

        Returns the stored :class:`Delegation` (its ``id`` is the delegation
        instance that registrations must bind to).
        """
        with self._lock:
            current = as_datetime(now, default=self._clock.now())
            assert current is not None
            start = as_datetime(valid_from) if valid_from is not None else current
            end = as_datetime(valid_until) if valid_until is not None else None
            if start is not None and end is not None and start >= end:
                raise InvalidInterval(f"委托有效期无效: {start.isoformat()} >= {end.isoformat()}")
            scope = prefix if isinstance(prefix, Prefix) else Prefix(prefix)
            window = TimeWindow(start, end)

            parent_node = self._resolve_delegation(parent) if parent is not None else None
            if parent_node is not None:
                chain = self._chain(parent_node.id)
                self._assert_chain_usable(chain)
                chain_text = " -> ".join(f"{n.delegatee}:{n.prefix}" for n in chain)
                for node in chain:
                    if not node.prefix.contains(scope):
                        raise PrefixOutOfScope(str(scope), str(node.prefix), chain=chain_text)
                    if not requested_window_within(window, node.window()):
                        raise ValidityOutOfScope(
                            window.describe(), node.window().describe()
                        )
                delegator_name = parent_node.delegatee
                parent_id: str | None = parent_node.id
                depth = parent_node.depth + 1
            else:
                delegator_name = delegator or ROOT_PRINCIPAL
                parent_id = None
                depth = 0

            delegation = Delegation(
                id=self._ids.new_id("delegation"),
                delegator=delegator_name,
                delegatee=delegatee,
                prefix=scope,
                valid_from=start,
                valid_until=end,
                parent_id=parent_id,
                depth=depth,
                created_at=current,
            )
            self._repo.add_delegation(delegation)
            return delegation

    def assign_prefix(
        self,
        team: str,
        prefix: str | Prefix,
        *,
        valid_from: datetime | str | None = None,
        valid_until: datetime | str | None = None,
        now: datetime | str | None = None,
    ) -> Delegation:
        """Allocate a service prefix to a team (root chain layer)."""
        return self.grant_delegation(
            team,
            prefix,
            delegator=ROOT_PRINCIPAL,
            valid_from=valid_from,
            valid_until=valid_until,
            now=now,
        )

    #: Readable alias for :meth:`assign_prefix`.
    allocate_prefix = assign_prefix
    grant_prefix = assign_prefix

    def delegate(
        self,
        parent: DelegationRef,
        delegatee: str,
        prefix: str | Prefix,
        *,
        valid_from: datetime | str | None = None,
        valid_until: datetime | str | None = None,
        now: datetime | str | None = None,
    ) -> Delegation:
        """Delegate a narrower scope from an existing delegation to a group.

        The delegator is the current holder (``delegatee``) of ``parent``.
        """
        return self.grant_delegation(
            delegatee,
            prefix,
            parent=parent,
            valid_from=valid_from,
            valid_until=valid_until,
            now=now,
        )

    #: Further narrowing / sub-delegation alias.
    sub_delegate = delegate
    delegate_scope = delegate
    create_delegation = grant_delegation
    grant_sub_delegation = delegate

    def get_delegation(self, delegation: DelegationRef) -> Delegation:
        """Return a delegation instance by id or object."""
        with self._lock:
            return self._resolve_delegation(delegation)

    def list_delegations(self) -> list[Delegation]:
        """Return all delegation instances (including revoked/expired ones)."""
        with self._lock:
            return list(self._repo.list_delegations())

    # ------------------------------------------------------------------ #
    # Registration: register concrete instances against a delegation
    # ------------------------------------------------------------------ #

    def register(
        self,
        authorization: DelegationRef,
        service_name: str,
        endpoint: str,
        *,
        prefix: str | Prefix | None = None,
        valid_from: datetime | str | None = None,
        valid_until: datetime | str | None = None,
        instance_id: str | None = None,
        now: datetime | str | None = None,
    ) -> Registration:
        """Register one service instance bound to a delegation instance.

        The registration prefix defaults to the delegation's granted prefix.
        The prefix must be contained in every chain prefix, and every
        explicitly supplied validity bound must stay inside every chain window;
        omitted bounds are open and are clipped by the chain-window
        intersection when effective liveness is evaluated.  A registration
        against a revoked/expired chain node is rejected.  The returned
        :class:`Registration` carries the stable :class:`InstanceIdentity`
        used by removal observers.
        """
        if not service_name or not isinstance(service_name, str):
            raise ValueError("service_name 不能为空")
        if not endpoint or not isinstance(endpoint, str):
            raise ValueError("endpoint 不能为空")

        with self._lock:
            auth = self._resolve_delegation(authorization)
            current = as_datetime(now, default=self._clock.now())
            assert current is not None

            chain = self._chain(auth.id)
            self._assert_chain_usable(chain)

            reg_prefix = prefix if prefix is not None else auth.prefix
            scope = reg_prefix if isinstance(reg_prefix, Prefix) else Prefix(reg_prefix)
            start = as_datetime(valid_from) if valid_from is not None else current
            end = as_datetime(valid_until) if valid_until is not None else None
            if start is not None and end is not None and start >= end:
                raise InvalidInterval(f"登记有效期无效: {start.isoformat()} >= {end.isoformat()}")
            window = TimeWindow(start, end)

            # The effective scope must satisfy the ENTIRE chain, not just the
            # leaf delegation the registration is bound to.  Open request
            # bounds are clipped by the chain intersection at query time.
            for node in chain:
                if not node.prefix.contains(scope):
                    raise PrefixOutOfScope(str(scope), str(node.prefix))
                if not requested_window_within(window, node.window()):
                    raise ValidityOutOfScope(window.describe(), node.window().describe())

            rid = instance_id or self._ids.new_id("registration")
            if self._repo.get_registration(rid) is not None:
                raise DuplicateRegistration(rid)

            registration = Registration(
                id=rid,
                service_name=service_name,
                prefix=scope,
                endpoint=endpoint,
                authorization_id=auth.id,
                owner=auth.delegatee,
                valid_from=start,
                valid_until=end,
                created_at=current,
            )
            self._repo.add_registration(registration)
            return registration

    #: Friendly aliases for :meth:`register`.
    register_instance = register
    register_service = register
    add_registration = register
    add_instance = register

    def get_registration(self, registration: RegistrationRef) -> Registration:
        """Return a registration by id or object (including removed ones)."""
        with self._lock:
            return self._resolve_registration(registration)

    def get_instance(self, instance_id: str) -> Registration:
        return self.get_registration(instance_id)

    def list_registrations(self) -> list[Registration]:
        """Return all registration records, including removed ones (audit)."""
        with self._lock:
            return list(self._repo.list_registrations())

    #: Alias used by callers that think in terms of "instances".
    list_instances = list_registrations

    # ------------------------------------------------------------------ #
    # Discovery / query of callable endpoints
    # ------------------------------------------------------------------ #

    def discover(
        self,
        prefix: str | Prefix | None = None,
        service_name: str | None = None,
        *,
        now: datetime | str | None = None,
        include_inactive: bool = False,
    ) -> list[CallableEndpoint]:
        """Query currently callable endpoints.

        Parameters
        ----------
        prefix:
            Optional scope query.  A registration matches when its served
            prefix is equal to the query or **narrower** (i.e. registered under
            the queried scope).  Segment boundaries apply (``pay.`` does not
            match ``payment``).
        service_name:
            Optional exact service-name filter (works across branches).
        now:
            Evaluation instant; defaults to the injected clock.  Expired
            instances are filtered out unless ``include_inactive=True``.
        include_inactive:
            Include revoked/removed and time-expired records (for audits).

        Returns a deterministic list of :class:`CallableEndpoint`.
        """
        with self._lock:
            at = as_datetime(now, default=self._clock.now())
            assert at is not None
            query = prefix if isinstance(prefix, Prefix) else (Prefix(prefix) if prefix is not None else None)
            endpoints: list[CallableEndpoint] = []
            for reg in self._repo.list_registrations():
                if not include_inactive and not self._is_live(reg, at):
                    continue
                if service_name is not None and reg.service_name != service_name:
                    continue
                if query is not None and not query.contains(reg.prefix):
                    continue
                endpoints.append(self._endpoint_view(reg))
            endpoints.sort(key=lambda e: (e.service_name, e.prefix, e.instance_id))
            return endpoints

    #: Common query aliases.
    query_endpoints = discover
    list_endpoints = discover
    find_endpoints = discover
    find = discover

    def route(
        self,
        lookup_prefix: str | Prefix,
        *,
        now: datetime | str | None = None,
    ) -> list[CallableEndpoint]:
        """Longest-prefix-match routing for a concrete lookup key.

        Unlike :meth:`discover` (scope subtree query), this returns live
        endpoints whose registered prefix **covers** ``lookup_prefix``; the
        most specific matching prefix wins.  If several instances share the
        winning prefix, all are returned (load-balanced candidates).
        """
        with self._lock:
            at = as_datetime(now, default=self._clock.now())
            assert at is not None
            key = lookup_prefix if isinstance(lookup_prefix, Prefix) else Prefix(lookup_prefix)
            candidates: list[tuple[int, CallableEndpoint]] = []
            for reg in self._repo.list_registrations():
                if not self._is_live(reg, at):
                    continue
                if reg.prefix.contains(key):
                    candidates.append((reg.prefix.depth(), self._endpoint_view(reg)))
            if not candidates:
                return []
            best_depth = max(depth for depth, _ in candidates)
            winners = [ep for depth, ep in candidates if depth == best_depth]
            winners.sort(key=lambda e: e.instance_id)
            return winners

    resolve_route = route

    # ------------------------------------------------------------------ #
    # Revocation and expiry
    # ------------------------------------------------------------------ #

    def revoke_delegation(
        self,
        delegation: DelegationRef,
        *,
        reason: str = "delegation_revoked",
        now: datetime | str | None = None,
        notify: bool = True,
    ) -> RemovalEvent:
        """Revoke a delegation layer and cascade-invalidate its whole subtree.

        Every live registration bound to this node or any descendant
        delegation is transitioned to ``removed`` and its exact
        :class:`InstanceIdentity` is delivered to observers in one
        :class:`RemovalEvent`.  Registrations bound to ancestors or sibling
        branches are untouched -- including a same-named service the superior
        registered directly under its own grant.

        Revoking an already-revoked node is a no-op that returns an empty
        event and does not re-notify observers (each instance is removed at
        most once).
        """
        with self._lock:
            at = as_datetime(now, default=self._clock.now())
            assert at is not None
            root = self._resolve_delegation(delegation)

            if root.status == GrantStatus.REVOKED:
                event = RemovalEvent(
                    removed_at=at,
                    reason=reason,
                    removals=[],
                    source_id=root.id,
                    event_id=self._ids.new_id("event"),
                )
                self._events.append(event)
                return event

            subtree_ids = self._subtree_ids(root.id)
            removed: list[RemovedInstance] = []

            # 1) Cascade-remove the actual live instances in the subtree.
            for reg in self._repo.list_registrations():
                if reg.authorization_id not in subtree_ids:
                    continue
                if reg.status != RegistrationStatus.ACTIVE:
                    continue  # already removed (explicit revoke / sweep)
                reg.status = RegistrationStatus.REMOVED
                reg.removed_at = at
                reg.removal_reason = RemovalReason.DELEGATION_REVOKED.value
                reg.removal_source_id = root.id
                self._repo.update_registration(reg)
                removed.append(
                    RemovedInstance(
                        identity=reg.identity(),
                        reason=RemovalReason.DELEGATION_REVOKED.value,
                        removed_at=at,
                        source_id=root.id,
                    )
                )

            # 2) Mark every delegation node in the subtree revoked.
            for node in self._repo.list_delegations():
                if node.id not in subtree_ids or node.status != GrantStatus.ACTIVE:
                    continue
                node.status = GrantStatus.REVOKED
                node.revoked_at = at
                node.revoke_reason = reason if node.id == root.id else f"cascade_revoked_by:{root.id}"
                self._repo.update_delegation(node)

            event = RemovalEvent(
                removed_at=at,
                reason=RemovalReason.DELEGATION_REVOKED.value,
                removals=removed,
                source_id=root.id,
                event_id=self._ids.new_id("event"),
            )
            self._events.append(event)
            if notify and removed:
                self._hub.publish(event)
            return event

    #: Short alias.
    revoke = revoke_delegation
    revoke_authorization = revoke_delegation
    remove_delegation = revoke_delegation

    def revoke_registration(
        self,
        registration: RegistrationRef,
        *,
        reason: str = "registration_revoked",
        now: datetime | str | None = None,
        notify: bool = True,
    ) -> RemovalEvent:
        """Remove a single registered instance and notify observers."""
        with self._lock:
            at = as_datetime(now, default=self._clock.now())
            assert at is not None
            reg = self._resolve_registration(registration)
            if reg.status == RegistrationStatus.REMOVED:
                event = RemovalEvent(
                    removed_at=at, reason=reason, removals=[], source_id=reg.id,
                    event_id=self._ids.new_id("event"),
                )
                self._events.append(event)
                return event

            reg.status = RegistrationStatus.REMOVED
            reg.removed_at = at
            reg.removal_reason = RemovalReason.REGISTRATION_REVOKED.value
            reg.removal_source_id = reg.id
            self._repo.update_registration(reg)

            removed_item = RemovedInstance(
                identity=reg.identity(),
                reason=RemovalReason.REGISTRATION_REVOKED.value,
                removed_at=at,
                source_id=reg.id,
            )
            event = RemovalEvent(
                removed_at=at,
                reason=RemovalReason.REGISTRATION_REVOKED.value,
                removals=[removed_item],
                source_id=reg.id,
                event_id=self._ids.new_id("event"),
            )
            self._events.append(event)
            if notify:
                self._hub.publish(event)
            return event

    remove_registration = revoke_registration

    def sweep_expired(
        self,
        now: datetime | str | None = None,
        *,
        notify: bool = True,
    ) -> RemovalEvent:
        """Remove live instances whose effective chain window has elapsed.

        The effective window is the intersection of the registration's own
        window and every delegation layer's window.  Removed identities are
        delivered to observers under reason ``expired``.  Also marks expired
        delegation nodes as ``EXPIRED``.
        """
        with self._lock:
            at = as_datetime(now, default=self._clock.now())
            assert at is not None
            removed: list[RemovedInstance] = []
            for reg in self._repo.list_registrations():
                if reg.status != RegistrationStatus.ACTIVE:
                    continue
                if self._effective_window(reg).contains(at):
                    continue
                reg.status = RegistrationStatus.REMOVED
                reg.removed_at = at
                reg.removal_reason = RemovalReason.EXPIRED.value
                self._repo.update_registration(reg)
                removed.append(
                    RemovedInstance(
                        identity=reg.identity(),
                        reason=RemovalReason.EXPIRED.value,
                        removed_at=at,
                        source_id=reg.authorization_id,
                    )
                )

            for node in self._repo.list_delegations():
                if node.status == GrantStatus.ACTIVE and not node.window().contains(at):
                    node.status = GrantStatus.EXPIRED
                    node.revoked_at = at
                    node.revoke_reason = "expired"
                    self._repo.update_delegation(node)

            event = RemovalEvent(
                removed_at=at,
                reason=RemovalReason.EXPIRED.value,
                removals=removed,
                event_id=self._ids.new_id("event"),
            )
            self._events.append(event)
            if notify and removed:
                self._hub.publish(event)
            return event

    expire = sweep_expired
    purge_expired = sweep_expired

    # ------------------------------------------------------------------ #
    # Internals
    # ------------------------------------------------------------------ #

    def _resolve_delegation(self, ref: DelegationRef) -> Delegation:
        if isinstance(ref, Delegation):
            delegation_id = ref.id
        elif isinstance(ref, str):
            delegation_id = ref
        else:
            raise TypeError(f"不支持的委托引用: {ref!r}")
        node = self._repo.get_delegation(delegation_id)
        if node is None:
            raise DelegationNotFound(delegation_id)
        return node

    def _resolve_registration(self, ref: RegistrationRef) -> Registration:
        registration_id = ref.id if isinstance(ref, Registration) else ref
        reg = self._repo.get_registration(registration_id)
        if reg is None:
            raise RegistrationNotFound(registration_id)
        return reg

    def _chain(self, delegation_id: str) -> list[Delegation]:
        """Return the chain root -> ... -> node for ``delegation_id``."""
        chain: list[Delegation] = []
        current_id: str | None = delegation_id
        seen: set[str] = set()
        while current_id is not None:
            if current_id in seen:  # pragma: no cover - defensive against cycles
                raise CatalogError(f"委托链存在环: {current_id}")
            seen.add(current_id)
            node = self._repo.get_delegation(current_id)
            if node is None:
                raise DelegationNotFound(current_id)
            chain.append(node)
            current_id = node.parent_id
        chain.reverse()
        return chain

    def _assert_chain_usable(self, chain: list[Delegation]) -> None:
        for node in chain:
            if node.status == GrantStatus.REVOKED:
                raise DelegationRevoked(node.id, node.revoke_reason or "revoked")
            if node.status == GrantStatus.EXPIRED:
                raise DelegationExpired(node.id)

    def _subtree_ids(self, root_id: str) -> set[str]:
        children: dict[str | None, list[str]] = {}
        for node in self._repo.list_delegations():
            children.setdefault(node.parent_id, []).append(node.id)
        result: set[str] = set()
        stack = [root_id]
        while stack:
            current = stack.pop()
            if current in result:
                continue
            result.add(current)
            stack.extend(children.get(current, []))
        return result

    def _effective_window(self, reg: Registration) -> TimeWindow:
        windows = [reg.window()]
        auth = self._repo.get_delegation(reg.authorization_id)
        if auth is not None:
            windows.extend(node.window() for node in self._chain(auth.id))
        return intersect_windows(windows)

    def _is_live(self, reg: Registration, at: datetime) -> bool:
        if reg.status != RegistrationStatus.ACTIVE:
            return False
        return self._effective_window(reg).contains(at)

    def _endpoint_view(self, reg: Registration) -> CallableEndpoint:
        return CallableEndpoint(
            instance_id=reg.id,
            service_name=reg.service_name,
            prefix=str(reg.prefix),
            endpoint=reg.endpoint,
            owner=reg.owner,
            authorization_id=reg.authorization_id,
            valid_from=reg.valid_from,
            valid_until=reg.valid_until,
        )
