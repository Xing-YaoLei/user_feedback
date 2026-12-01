"""命令行入口。

用法::

    python3 -m broker_redeliver demo                 # 运行三分支返投完整演示（内存）
    python3 -m broker_redeliver demo --json-receipts # 回执/发送日志落盘到 .runtime/demo
    python3 -m broker_redeliver query \
        --receipts-file .runtime/demo/receipts.json \
        --request-id REQ-DEMO-0001                   # 响应丢失后凭请求号查询回执
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Sequence

from .domain import (
    DeliveryRecord,
    DeliveryStatus,
    FailureInfo,
    RedeliveryRequest,
    Subscription,
    SubscriptionState,
)
from .factory import (
    FAILURE_CAUSE_TIMEOUT,
    PUBLISH_ID,
    TOPIC,
    build_demo_world,
    default_runtime_dir,
)
from .json_store import JsonReceiptStore

DEMO_REQUEST_ID = "REQ-DEMO-0001"
DEMO_ACTOR = "oncall-zhangsan"


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="broker_redeliver",
        description="Broker 死信指定失败分支返投模块（CODE-223）",
    )
    subparsers = parser.add_subparsers(dest="command")

    demo_parser = subparsers.add_parser("demo", help="运行三分支扇出返投的完整演示")
    demo_parser.add_argument(
        "--json-receipts",
        action="store_true",
        help="把回执与下游发送日志写入工作区 .runtime/demo（JSON/JSONL）",
    )
    demo_parser.add_argument(
        "--runtime-dir",
        type=str,
        default=None,
        help="运行数据目录（默认 <项目根>/.runtime/demo）",
    )

    query_parser = subparsers.add_parser("query", help="凭 request_id 查询已持久化的回执")
    query_parser.add_argument(
        "--receipts-file",
        type=str,
        required=True,
        help="JsonReceiptStore 的回执 JSON 文件路径",
    )
    query_parser.add_argument("--request-id", type=str, required=True, help="原返投请求 ID")

    return parser


def run_demo(*, json_receipts: bool = False, runtime_dir: str | Path | None = None) -> int:
    """执行题面场景的可打印演示，返回进程退出码。"""
    lines: list[str] = []

    def out(text: str = "") -> None:
        lines.append(text)

    world = build_demo_world(json_receipts=json_receipts, runtime_dir=runtime_dir)
    service = world.service
    scenario = world.scenario
    assert scenario is not None

    out("=" * 78)
    out("Broker 返投模块演示 —— CODE-223：从死信记录返投指定失败分支")
    out("=" * 78)

    out(f"[1] 一次发布 {scenario.publish_id}（topic={scenario.topic}）扇出到 3 条分支：")
    for branch in ("risk", "notify", "settle"):
        record = scenario.record(branch)
        subscription = scenario.subscriptions[branch]
        if record.status is DeliveryStatus.DELIVERED:
            state_text = "delivered（已结算）"
        else:
            state_text = f"failed / cause={record.failure.cause}（死信）"
        out(
            f"    - {subscription.subscription_id} {subscription.display_name:<5} "
            f"别名={record.queue_alias:<18} 记录={record.record_id:<14} -> {state_text}"
        )

    dead_letters = service.find_dead_letters(cause=FAILURE_CAUSE_TIMEOUT)
    out(
        f"[2] 值班按故障原因 {FAILURE_CAUSE_TIMEOUT} 检索死信组，命中 "
        f"{len(dead_letters)} 条：" + ", ".join(r.record_id for r in dead_letters)
    )
    out("    处理策略：只选择其中失败的“通知分支”补投；其他分支仍按各自记录结算。")

    # 队列别名迁移：记录里的旧别名保留为快照，路由以稳定订阅身份重新解析。
    out("[3] 模拟队列别名迁移：sub-notify-001  queue.notify.main -> queue.notify.v2")
    world.queues.rename("queue.notify.main", "queue.notify.v2", queue="q.notify.v2")
    world.subscriptions.rename_queue_alias(
        "sub-notify-001", "queue.notify.v2", at=world.clock.now()
    )
    out("    旧别名绑定已摘除；原记录 dr-notify-001 仍快照旧别名，返投按稳定身份定位。")

    notify_record = scenario.record("notify")
    request = RedeliveryRequest(
        request_id=DEMO_REQUEST_ID,
        reason="DOWNSTREAM_TIMEOUT 根因已修复，值班只补投通知分支",
        actor=DEMO_ACTOR,
    )
    out(f"[4] 提交本次返投请求 request_id={request.request_id}，"
        f"目标记录={notify_record.record_id}，稳定订阅=sub-notify-001")
    result = service.redeliver(notify_record, "sub-notify-001", request)
    out(f"    结果: ok={result.ok} status={result.status.value if result.status else None}")
    out(f"    {result.message}")
    receipt = result.receipt
    assert receipt is not None
    out(f"    关联回执 {receipt.receipt_id}（status={receipt.status.value}）")
    out(f"      关联链: request={receipt.request_id} | record={receipt.record_id} "
        f"| failure={receipt.failure_id} | publish={receipt.publish_id}")
    out(f"      路由解析: 快照别名 {receipt.original_queue_alias} -> "
        f"当前别名 {receipt.resolved_queue_alias} / 物理队列 {receipt.target_queue}")
    out(f"      下游消息: message={receipt.redelivery_message_id} "
        f"broker_ack={receipt.broker_message_id}")

    # 响应丢失：同一 request_id 查询 + 重复提交。
    out("[5] 模拟受理响应丢失：用原 request_id 查询回执，并以同一请求重试")
    queried = service.query_receipt(DEMO_REQUEST_ID)
    out(
        "    query_receipt -> "
        f"{queried.receipt_id if queried else None} "
        f"(status={queried.status.value if queried else None})"
    )
    retry_result = service.redeliver(notify_record, "sub-notify-001", request)
    out(
        f"    重复提交: duplicate={retry_result.duplicate} "
        f"回执={retry_result.receipt.receipt_id if retry_result.receipt else None} "
        f"Broker 累计发送={world.broker.sent_count}（期望 1，不重复补发）"
    )

    # 隔离性核对。
    out("[6] 下游各队列实际收到的补发数量：")
    queue_checks = [
        ("risk", scenario.queues["risk"]),
        ("notify(新别名)", "q.notify.v2"),
        ("settle", scenario.queues["settle"]),
    ]
    for label, queue_name in queue_checks:
        count = len(world.broker.messages_for(queue_name))
        out(f"    {label:<16} 队列 {queue_name:<14} 收到 {count} 条")
    out("    结论：下游只收到发给通知分支的 1 条指定补发；风控分支维持 delivered，"
        "对账分支维持 failed，均按各自记录结算。")

    # 两类守卫原因分别演示。
    out("[7] 两类阻断情形分别报告原因（均不产生下游消息）：")
    revoked_record = DeliveryRecord(
        record_id="dr-legacy-001",
        publish_id=PUBLISH_ID,
        topic=TOPIC,
        subscription_id="sub-legacy-001",
        queue_alias="queue.legacy.main",
        status=DeliveryStatus.FAILED,
        payload=dict(scenario.payload),
        failure=FailureInfo(
            failure_id="flt-legacy-001",
            cause="UPSTREAM_500",
            message="旧营销分支上游 500",
            attempts=1,
            occurred_at=world.clock.now(),
        ),
        created_at=world.clock.now(),
    )
    world.records.add(revoked_record)
    world.subscriptions.add(
        Subscription(
            subscription_id="sub-legacy-001",
            queue_alias="queue.legacy.main",
            state=SubscriptionState.REVOKED,
            display_name="旧营销分支",
            revoked_at=world.clock.now(),
        )
    )
    world.queues.bind("queue.legacy.main", "q.legacy.main")
    revoked_result = service.redeliver(
        revoked_record,
        "sub-legacy-001",
        RedeliveryRequest(request_id="REQ-DEMO-REVOKED", actor=DEMO_ACTOR),
    )
    out(f"    (a) 原订阅已撤销 -> reason={revoked_result.reason.value}")
    out(f"        {revoked_result.message}")

    retrying_record = DeliveryRecord(
        record_id="dr-retry-001",
        publish_id=PUBLISH_ID,
        topic=TOPIC,
        subscription_id="sub-retry-001",
        queue_alias="queue.retry.main",
        status=DeliveryStatus.FAILED,
        payload=dict(scenario.payload),
        failure=FailureInfo(
            failure_id="flt-retry-001",
            cause=FAILURE_CAUSE_TIMEOUT,
            message="重试调度器正在执行第 2 次自动重试",
            attempts=2,
            occurred_at=world.clock.now(),
        ),
        created_at=world.clock.now(),
    )
    world.records.add(retrying_record)
    world.subscriptions.add(
        Subscription(
            subscription_id="sub-retry-001",
            queue_alias="queue.retry.main",
            display_name="重试中分支",
        )
    )
    world.queues.bind("queue.retry.main", "q.retry.main")
    world.retries.start("flt-retry-001", ttl_seconds=300)
    retry_guard_result = service.redeliver(
        retrying_record,
        "sub-retry-001",
        RedeliveryRequest(request_id="REQ-DEMO-RETRY", actor=DEMO_ACTOR),
    )
    out(f"    (b) 同一失败自动重试执行中 -> reason={retry_guard_result.reason.value}")
    out(f"        {retry_guard_result.message}")
    out(f"    守卫后 Broker 总发送数仍为 {world.broker.sent_count}（阻断请求零投递）。")

    if json_receipts:
        runtime = Path(runtime_dir) if runtime_dir is not None else default_runtime_dir() / "demo"
        out(f"[8] 回执已持久化：{runtime / 'receipts.json'}")
        out(f"    可查询：python3 -m broker_redeliver query "
            f"--receipts-file {runtime / 'receipts.json'} --request-id {DEMO_REQUEST_ID}")

    out("=" * 78)
    out("验证：python3 -B -m unittest discover -s tests -v")
    print("\n".join(lines))
    return 0


def run_query(*, receipts_file: str, request_id: str) -> int:
    """从 JSON 回执存储查询单个请求的回执。"""
    store = JsonReceiptStore(Path(receipts_file))
    receipt = store.get(request_id)
    if receipt is None:
        print(f"未找到 request_id={request_id!r} 的回执：{receipts_file}")
        return 1
    print(json.dumps(receipt.to_dict(), ensure_ascii=False, indent=2))
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    if args.command == "demo":
        return run_demo(json_receipts=args.json_receipts, runtime_dir=args.runtime_dir)
    if args.command == "query":
        return run_query(receipts_file=args.receipts_file, request_id=args.request_id)
    parser.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
