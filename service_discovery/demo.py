"""Deterministic end-to-end demonstration of the CODE-229 semantics.

Run with::

    python3 -B -m service_discovery demo

It reproduces, entirely with a :class:`~service_discovery.clock.FakeClock` and a
:class:`~service_discovery.transport.ScriptedTransport`:

1. an old shard's stale empty response arriving late while a new shard times
   out at the same deadline -> the caller must see UNKNOWN, never cached empty;
2. a fully consistent empty query -> negative certificate cached with TTL;
3. scope narrowing at the same directory version -> cache reused with no fan-out;
4. a rebalance (v1 -> v2) -> old evidence reused only for fragments whose shard
   identity still corresponds; moved ranges are queried fresh;
5. TTL expiry -> full re-query and a fresh v2 certificate;
6. instances from a healthy shard plus an unavailable shard -> instances and the
   unknown range are returned together.
"""

from __future__ import annotations

from collections.abc import Callable

from .aggregator import DiscoveryClient
from .clock import FakeClock
from .directory import parse_directory
from .model import QueryStatus, UnknownReason
from .ranges import KeyRange
from .transport import ScriptedCall, ScriptedTransport

DIR_V1 = {
    "version": 1,
    "shards": {"old-shard": [[0, 200]]},
}

# Rebalance: the old shard keeps [0, 100); a new shard owns [100, 200).
DIR_V2_REBALANCED = {
    "version": 2,
    "shards": {
        "old-shard": [[0, 100]],
        "new-shard": [[100, 200]],
    },
}

DIR_V1_TWO_SHARDS = {
    "version": 1,
    "shards": {
        "alpha": [[0, 100]],
        "beta": [[100, 200]],
    },
}

DIR_V2_RESHUFFLED = {
    "version": 2,
    "shards": {
        "alpha": [[0, 120]],   # alpha retained, its range grew
        "gamma": [[120, 200]],  # beta replaced by gamma
    },
}


def _section(title: str, out: Callable[[str], None]) -> None:
    out("")
    out("=" * 78)
    out(title)
    out("=" * 78)


def run_demo(out: Callable[[str], None] = print) -> int:
    failures: list[str] = []

    def check(condition: bool, message: str) -> None:
        out(f"  [{'PASS' if condition else 'FAIL'}] {message}")
        if not condition:
            failures.append(message)

    # ------------------------------------------------------------------
    # Scenario 1: late stale empty from old shard + timeout of new shard.
    # ------------------------------------------------------------------
    _section("场景 1：旧分片空响应迟到（v1 载荷），新分片同时超时 —— 必须是未知", out)
    clock = FakeClock(0.0)
    transport = ScriptedTransport({
        # The old shard's empty answer is a stale v1 payload and arrives at
        # t=12s, after the 10s deadline.
        "old-shard": [
            ScriptedCall.raw(
                {"shard_id": "old-shard", "dir_version": 1, "status": "empty"},
                at=12.0,
            )
        ],
        # The new shard hits the deadline with a timeout at t=10s.
        "new-shard": [ScriptedCall.timeout(at=10.0)],
    })
    client = DiscoveryClient(transport, clock=clock, timeout=10.0, cache_ttl=30.0)
    result = client.query(KeyRange(0, 200), parse_directory(DIR_V2_REBALANCED))
    out(result.render())

    check(result.status is QueryStatus.UNKNOWN, "整体状态为 UNKNOWN（不是 empty_confirmed）")
    check(not result.confirmed_empty, "confirmed_empty is False")
    check(result.unknown_ranges == (KeyRange(0, 200),),
          f"未知范围合并为 [0, 200)，实际 {result.unknown_ranges}")
    reasons_by_range = {item.range: item.reason_codes() for item in result.unknown}
    check("late_response" in reasons_by_range.get(KeyRange(0, 100), ()),
          "旧分片 [0,100) 标注 late_response")
    check("version_mismatch" in reasons_by_range.get(KeyRange(0, 100), ()),
          "旧分片迟到的 v1 空结果同时标注 version_mismatch")
    check(reasons_by_range.get(KeyRange(100, 200)) == ("timeout",),
          "新分片 [100,200) 标注 timeout")
    check(len(result.late) == 1 and result.late[0].response.is_empty,
          "迟到的空响应被记录但未采用")
    check(client.cache.stats.certificates_written == 0 and len(client.cache) == 0,
          "部分失败没有写入任何负缓存")
    check(client.cache.find("old-shard", KeyRange(0, 100)) == (),
          "迟到空响应没有进入缓存证据")

    # ------------------------------------------------------------------
    # Scenario 2: happy-path negative caching + scope narrowing reuse.
    # ------------------------------------------------------------------
    _section("场景 2：同版本全空 -> 写负缓存；查询范围缩小 -> 直接沿用", out)
    clock2 = FakeClock(0.0)
    transport2 = ScriptedTransport({
        "alpha": [ScriptedCall.empty("alpha", 1, at=1.0)],
        "beta": [ScriptedCall.empty("beta", 1, at=1.0)],
    })
    client2 = DiscoveryClient(transport2, clock=clock2, timeout=5.0, cache_ttl=30.0)
    first = client2.query(KeyRange(0, 200), parse_directory(DIR_V1_TWO_SHARDS))
    out(first.render())
    check(first.status is QueryStatus.EMPTY_CONFIRMED, "首次全空查询确认 empty_confirmed")
    check(first.cached_certificate_written and len(client2.cache) == 1,
          "写入了 1 张空结果证书")
    check(len(transport2.calls) == 2, "两个分片各发起一次调用")

    narrowed = client2.query(KeyRange(0, 100), parse_directory(DIR_V1_TWO_SHARDS))
    out(narrowed.render())
    check(narrowed.status is QueryStatus.EMPTY_CONFIRMED, "缩小范围后仍确认空")
    check(len(transport2.calls) == 2, "缩小查询完全命中缓存，没有新的分片调用")
    check(bool(narrowed.cache_hits), "结果包含缓存复用记录")

    # ------------------------------------------------------------------
    # Scenario 3: rebalance v1 -> v2; reuse only corresponding evidence.
    # ------------------------------------------------------------------
    _section("场景 3：分片重分配 v1 -> v2；旧缓存仅在当前范围仍有对应证据时沿用", out)
    transport3 = ScriptedTransport({
        # alpha still owns [0,120); cache only covers [0,100), so [100,120) is live.
        "alpha": [ScriptedCall.empty("alpha", 2, at=1.0)],
        # gamma is the new owner of [120,200); no old evidence for gamma.
        "gamma": [ScriptedCall.empty("gamma", 2, at=1.0)],
    })
    client2.transport = transport3  # keep the same cache and clock
    reshuffled = client2.query(KeyRange(0, 200), parse_directory(DIR_V2_RESHUFFLED))
    out(reshuffled.render())
    call_desc = [(call.shard_id, str(call.range), call.dir_version) for call in transport3.calls]
    check(reshuffled.status is QueryStatus.EMPTY_CONFIRMED,
          "重分配后拼接缓存+新鲜证据仍确认全空")
    check(call_desc == [("alpha", "[100, 120)", 2), ("gamma", "[120, 200)", 2)],
          f"只对无对应证据的残段发起调用，实际 {call_desc}")
    reused = {(hit.shard_id, str(hit.reused_range), hit.evidence_version)
              for hit in reshuffled.cache_hits}
    check(("alpha", "[0, 100)", 1) in reused, "alpha 的 [0,100) v1 证据被沿用")
    check(len(client2.cache) == 1 and client2.cache.certificates()[0].dir_version == 1,
          "混合证据查询不新建证书，旧 v1 证书保留")

    clock2.advance(31.0)  # beyond the 30s TTL
    transport4 = ScriptedTransport({
        "alpha": [ScriptedCall.empty("alpha", 2, at=1.0)],
        "gamma": [ScriptedCall.empty("gamma", 2, at=1.0)],
    })
    client2.transport = transport4
    after_ttl = client2.query(KeyRange(0, 200), parse_directory(DIR_V2_RESHUFFLED))
    out(after_ttl.render())
    check(after_ttl.status is QueryStatus.EMPTY_CONFIRMED, "TTL 过期后重新查询仍全空")
    check(len(transport4.calls) == 2, "TTL 过期后两个分片全部重新查询")
    check(len(client2.cache) == 1 and client2.cache.certificates()[0].dir_version == 2,
          "过期证书被清除并写入 v2 新证书")

    # ------------------------------------------------------------------
    # Scenario 4: instances + unavailable shard -> instances and unknown ranges.
    # ------------------------------------------------------------------
    _section("场景 4：一个分片返回实例，另一个分片不可用 —— 实例与未知范围同时返回", out)
    clock4 = FakeClock(0.0)
    transport5 = ScriptedTransport({
        "alpha": [
            ScriptedCall.instances(
                "alpha", 1,
                [{"id": "inst-1", "address": "10.0.0.1:8080", "labels": {"zone": "a"}}],
                at=0.5,
            )
        ],
        "beta": [ScriptedCall.unavailable("connection refused", at=0.5)],
    })
    client4 = DiscoveryClient(transport5, clock=clock4, timeout=5.0)
    partial = client4.query(KeyRange(0, 200), parse_directory(DIR_V1_TWO_SHARDS))
    out(partial.render())
    check(partial.status is QueryStatus.PARTIAL, "状态为 PARTIAL")
    check([inst.id for inst in partial.instances] == ["inst-1"], "返回了 alpha 的实例")
    check(partial.unknown_ranges == (KeyRange(100, 200),),
          f"未覆盖范围为 [100,200)，实际 {partial.unknown_ranges}")
    check(partial.unknown[0].reasons == (UnknownReason.UNAVAILABLE,), "beta 标注 unavailable")
    check(client4.cache.stats.certificates_written == 0, "存在未知范围时不缓存空")

    _section("演示结论", out)
    if failures:
        out(f"演示中有 {len(failures)} 项断言失败：")
        for message in failures:
            out(f"  - {message}")
        return 1
    out("所有场景断言通过：未知与确定为空严格区分；负缓存只在同版本全分片明确空时写入；")
    out("旧缓存仅在当前范围仍有同一分片的对应证据时沿用。")
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(run_demo())
