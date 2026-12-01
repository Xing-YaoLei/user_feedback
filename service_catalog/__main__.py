"""Runnable demo entry point: ``python3 -m service_catalog``.

The scenario exercises every requirement from the task statement with a
controllable clock and deterministic ids:

1. root prefix allocation to a team;
2. team narrows scope and delegates to an on-call group;
3. the group registers an instance bound to that delegation instance;
4. the group further narrows and sub-delegates to a squad;
5. query callable endpoints;
6. revoke the middle layer -> subtree cascade + observer identities;
7. the superior's direct same-named registration stays discoverable;
8. the old group is re-authorized with a NEW delegation instance; old
   registrations stay dead until explicitly re-registered.
"""

from __future__ import annotations

import sys
from datetime import timezone

from .clock import FakeClock
from .ids import SequentialIdGenerator
from .observer import RecordingObserver
from .catalog import ServiceCatalog


def _line(char: str = "=", width: int = 72) -> str:
    return char * width


def run_demo() -> int:
    clock = FakeClock("2026-06-01T09:00:00+00:00")
    catalog = ServiceCatalog(clock=clock, id_generator=SequentialIdGenerator())
    observer = RecordingObserver()
    catalog.add_observer(observer)

    print(_line())
    print("服务目录委托链演示（可控时钟 2026-06-01T09:00:00Z）")
    print(_line())

    # 1) 目录把 pay. 前缀分给支付团队（链的根授权层）
    team_grant = catalog.assign_prefix(
        "payments-team",
        "pay.",
        valid_from="2026-01-01T00:00:00Z",
        valid_until="2026-12-31T23:59:59Z",
    )
    print(f"\n[1] 根授权: {team_grant.id}  {team_grant.delegator} -> {team_grant.delegatee}"
          f"  prefix={team_grant.prefix}  until={team_grant.valid_until.isoformat()}")

    # 上级（团队）自己先直接登记一个同名服务实例
    direct = catalog.register(
        team_grant,
        "refund-service",
        "https://refund-team.example.internal:8080",
        prefix="pay.refund.",
        instance_id="reg-team-direct",
    )
    print(f"    上级直接登记同名实例: {direct.id} -> {direct.endpoint}")

    # 2) 团队把更小的 pay.refund. 委托给值守小组
    oncall_grant = catalog.delegate(
        team_grant,
        "pay-oncall",
        "pay.refund.",
        valid_from="2026-01-01T00:00:00Z",
        valid_until="2026-09-30T23:59:59Z",
    )
    print(f"\n[2] 转委托(中间层): {oncall_grant.id}  {oncall_grant.delegator} -> "
          f"{oncall_grant.delegatee}  prefix={oncall_grant.prefix}")

    old_oncall = catalog.register(
        oncall_grant,
        "refund-service",
        "https://refund-oncall-old.example.internal:8443",
        instance_id="reg-oncall-old",
    )
    print(f"    值守小组按委托实例登记: {old_oncall.id} -> {old_oncall.endpoint}")

    # 3) 继续缩小范围转委托给重试小组
    squad_grant = catalog.sub_delegate(
        oncall_grant,
        "refund-retry-squad",
        "pay.refund.retry.",
        valid_from="2026-01-01T00:00:00Z",
        valid_until="2026-08-31T23:59:59Z",
    )
    retry_worker = catalog.register(
        squad_grant,
        "refund-retry-worker",
        "https://retry-worker.example.internal:9000",
        instance_id="reg-retry-worker",
    )
    print(f"\n[3] 再转委托: {squad_grant.id} -> {squad_grant.delegatee}  "
          f"prefix={squad_grant.prefix}")
    print(f"    重试小组登记: {retry_worker.id} -> {retry_worker.endpoint}")

    # 4) 查询
    print("\n[4] discover(service_name='refund-service') 撤销前:")
    for ep in catalog.discover(service_name="refund-service"):
        print(f"    - {ep.instance_id}  prefix={ep.prefix}  endpoint={ep.endpoint}")
    print("    discover(prefix='pay.refund.'):")
    for ep in catalog.discover(prefix="pay.refund."):
        print(f"    - {ep.instance_id}  service={ep.service_name}  endpoint={ep.endpoint}")

    # 5) 撤销中间层
    print(f"\n[5] 撤销中间委托 {oncall_grant.id} ...")
    event = catalog.revoke_delegation(oncall_grant)
    print("    观察者收到的实际移除实例身份:")
    for identity in event.identities:
        print(f"    x {identity.instance_id}  service={identity.service_name}  "
              f"prefix={identity.prefix}  endpoint={identity.endpoint}")
    print(f"    本次事件移除实例数: {len(event)}；RecordingObserver 累计事件数: "
          f"{len(observer.events)}")

    print("\n[6] 撤销后 discover(service_name='refund-service'):")
    survivors = catalog.discover(service_name="refund-service")
    for ep in survivors:
        print(f"    + {ep.instance_id}  (authorization={ep.authorization_id})  "
              f"endpoint={ep.endpoint}")
    assert [ep.instance_id for ep in survivors] == ["reg-team-direct"], "上级同名直登实例必须存活"
    print("    -> 上级直接登记的同名服务仍可发现；值守/重试分支实例已一起失效。")

    # 6) 旧小组重新获得授权：新的委托实例，旧登记不会自动回来
    print("\n[7] 旧小组 pay-oncall 重新获得授权（新委托实例）...")
    new_grant = catalog.delegate(
        team_grant,
        "pay-oncall",
        "pay.refund.",
        valid_from="2026-06-01T00:00:00Z",
        valid_until="2026-12-31T23:59:59Z",
    )
    print(f"    新委托实例: {new_grant.id}（旧实例 {oncall_grant.id} 状态="
          f"{catalog.get_delegation(oncall_grant).status.value}）")
    before_reregister = catalog.discover(service_name="refund-service")
    print(f"    重新登记前同名服务端点: {[ep.instance_id for ep in before_reregister]}")
    assert all(ep.instance_id != "reg-oncall-old" for ep in before_reregister)

    new_oncall = catalog.register(
        new_grant,
        "refund-service",
        "https://refund-oncall-new.example.internal:8443",
        instance_id="reg-oncall-new",
    )
    print(f"    小组凭新委托重新登记: {new_oncall.id} -> {new_oncall.endpoint}")
    after = catalog.discover(service_name="refund-service")
    print("    重新登记后 discover(service_name='refund-service'):")
    for ep in after:
        print(f"    + {ep.instance_id}  (authorization={ep.authorization_id})  "
              f"endpoint={ep.endpoint}")
    assert {ep.instance_id for ep in after} == {"reg-team-direct", "reg-oncall-new"}

    print("\n" + _line())
    print("演示完成：链范围约束、级联撤销、观察者身份、重新登记语义均已按题面生效。")
    print(_line())
    return 0


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args in (["-h"], ["--help"]):
        print("用法: python3 -m service_catalog [demo]")
        print("运行内置端到端演示（默认子命令为 demo）。")
        return 0
    command = args[0] if args else "demo"
    if command == "demo":
        return run_demo()
    print(f"未知子命令: {command!r}；可用: demo", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
