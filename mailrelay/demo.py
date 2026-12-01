"""``python3 -m mailrelay`` 的确定性演示。

用 FakeClock + ScriptedDeliveryAdapter 完整走一遍题面场景：

1. 第 1 轮把同一封信投给 @example.com 的 4 位收件人：
   alice 成功、bob 临时拒绝（30s 后重试）、carol 临时拒绝（10s 后
   重试）、dave 的应答在本轮丢失（部分丢失）；
2. 时钟前进 10s，按各自等待时点组第 2 批：carol（10s 到期）与
   dave（丢失后立即重新排队）同批；bob 的 30s 时点未到，不入批；
   carol 永久拒绝，dave 又收到临时拒绝；
3. 第 1 轮丢失的 dave 旧回执迟到（成功），被归到第 1 轮并使
   dave 结清、退出后续批次；
4. 时钟前进到 30s，第 3 批只有 bob，成功；全部结清。

运行：``python3 -B -m mailrelay``
"""

from __future__ import annotations

import sys

from . import (
    Envelope,
    FakeClock,
    LateReceipt,
    MessageBody,
    RelayScheduler,
    ReceiptOutcome,
    ScriptedDeliveryAdapter,
    ExponentialBackoff,
    permanent,
    result,
    success,
    temporary,
)

DEMO_MESSAGE_ID = "demo-code222"
CLOCK_START = 1_700_000_000.0
RECIPIENTS = (
    "alice@example.com",
    "bob@example.com",
    "carol@example.com",
    "dave@example.com",
)


def _out(line: str = "") -> None:
    print(line, flush=True)


def _t(clock: FakeClock, value: float) -> str:
    """把绝对时钟读数格式化为相对演示起点的秒数。"""
    return f"t+{value - CLOCK_START:g}s"


def _print_rounds(submission, clock: FakeClock) -> None:
    for round_record in submission.rounds:
        _out(
            f"  第 {round_record.round_no} 轮 {_t(clock, round_record.dispatched_at)} "
            f"状态={round_record.status.value} 批次={list(round_record.recipients)}"
        )
        for address in round_record.recipients:
            recorded = round_record.receipts.get(address)
            if recorded is None:
                _out(f"      - {address}: <应答缺失，已重新排队>")
            else:
                late_tag = " [迟到补归档]" if recorded.late else ""
                code = f" code={recorded.code}" if recorded.code is not None else ""
                _out(
                    f"      - {address}: {recorded.outcome.value}{code}"
                    f" -> 归档于第 {recorded.round_no} 轮{late_tag}"
                )


def main(argv: "list[str] | None" = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    _out("=" * 72)
    _out("mailrelay CODE-222 演示：按收件人处理投递回执（确定性可控时钟）")
    _out("=" * 72)

    clock = FakeClock(start=CLOCK_START)
    envelope = Envelope(
        sender="newsletter@relay.example",
        recipients=RECIPIENTS,
    )
    body = MessageBody(
        "From: newsletter@relay.example\n"
        "To: alice/bob/carol/dave@example.com\n"
        "Subject: 周五简报（同一封正文，所有轮次共用）\n\n"
        "这是本次提交唯一的正文实例；无论第几轮、投给哪位收件人，"
        "适配器拿到的都是同一个 MessageBody 对象。\n"
    )

    adapter = ScriptedDeliveryAdapter(
        rules=[
            # 第 1 轮：逐人结论；dave 没有回执 => 该人应答丢失（部分丢失）
            result(
                success("alice@example.com"),
                temporary("bob@example.com", retry_after=30.0),
                temporary("carol@example.com", retry_after=10.0),
            ),
            # 第 2 轮（t+10）：carol 已到 10s 等待点；dave 丢失后立即重排
            result(
                permanent("carol@example.com", code=550, detail="550 mailbox not found"),
                temporary("dave@example.com", retry_after=20.0),
            ),
            # 第 3 轮（t+30）：只有 bob 到了自己的 30s 等待点
            result(success("bob@example.com")),
        ],
        name="demo-smtp-adapter",
    )

    with RelayScheduler(
        adapter,
        clock=clock,
        retry_policy=ExponentialBackoff(base_delay=1.0),
        loss_retry_delay=0.0,
    ) as scheduler:
        submission = scheduler.submit(envelope, body, message_id=DEMO_MESSAGE_ID)

        _out("\n[1] 第 1 轮派发（4 人同批，正文对象 id=%#x）" % id(body))
        scheduler.tick(submission)
        _print_rounds(submission, clock)
        view = submission.address_view("dave@example.com")
        _out(f"    dave 当前状态: {view.state.value}（next_due_at={_t(clock, view.next_due_at) if view.next_due_at is not None else '-'}）")
        bob_due = submission.address_view("bob@example.com").next_due_at
        carol_due = submission.address_view("carol@example.com").next_due_at
        _out(f"    bob 等待时点: {_t(clock, bob_due)}")
        _out(f"    carol 等待时点: {_t(clock, carol_due)}")

        _out("\n[2] 时钟前进 10s —— 按各地址等待时点重新组批")
        clock.advance(10.0)
        tick2 = scheduler.tick(submission)
        _out(f"    本次批次轮次: {tick2.round_numbers}")
        _print_rounds(submission, clock)

        _out("\n[3] 第 1 轮 dave 的旧回执迟到（250 成功）——归到原收件人与原轮次")
        late = LateReceipt(
            message_id=submission.message_id,
            round_no=1,
            address="dave@example.com",
            outcome=ReceiptOutcome.SUCCESS,
            code=250,
            detail="250 Delivered (late response from attempt 1)",
            issued_at=clock.now() - 10.0,
        )
        recorded = scheduler.ingest_late_receipt(late)
        _out(
            f"    归档结果: {recorded.address} -> 第 {recorded.round_no} 轮 "
            f"late={recorded.late} outcome={recorded.outcome.value}"
        )
        dave_view = submission.address_view("dave@example.com")
        _out(
            f"    dave 当前状态: {dave_view.state.value}，结清轮次="
            f"{dave_view.terminal_round_no}（迟到的第 1 轮成功回执直接使其结清）"
        )

        _out("\n[4] 时钟前进 20s（到达 bob 的 30s 等待点）—— 第 3 批仅 bob")
        clock.advance(20.0)
        tick3 = scheduler.tick(submission)
        _out(f"    本次批次轮次: {tick3.round_numbers}，新结清: {tick3.settled_now}")
        _print_rounds(submission, clock)

        _out("\n[5] 逐地址最终状态")
        snapshot = submission.snapshot()
        for addr_view in snapshot.addresses:
            terminal = f"第 {addr_view.terminal_round_no} 轮" if addr_view.terminal_round_no else "-"
            code = f"code={addr_view.code}" if addr_view.code is not None else ""
            _out(
                f"    {addr_view.address:<22} state={addr_view.state.value:<18} "
                f"结清于 {terminal:<8} {code}"
            )

        same_body = all(attempt.body is body for attempt in adapter.attempts)
        _out("\n[6] 不变量核对")
        _out(f"    适配器调用轮次总数: {adapter.deliver_calls}（脚本 3 轮）")
        _out(f"    每一轮拿到的都是同一个正文对象: {same_body}")
        _out(
            "    各轮批次组成: "
            + "; ".join(
                f"R{a.round_no}={list(a.recipients)}" for a in adapter.attempts
            )
        )
        _out(f"    整封信是否全部结清: {snapshot.settled}")
        _out(f"    计数: {snapshot.counts()}")

    _out("\n" + "=" * 72)
    if snapshot.settled:
        _out("演示完成：本次提交的全部收件人均已结清。")
        return 0
    _out("演示异常：仍有收件人未结清。", file=sys.stderr)
    return 1


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
