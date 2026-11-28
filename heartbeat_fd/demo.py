"""可直接运行的最小演示：

    python3 -m heartbeat_fd.demo

场景：成员先产生若干心跳并得到一个 phi 分值；之后补报一段跨越两个心跳
间隔的本地暂停（迟报），再插入一条重复心跳（应被忽略），展示后续查询如何
重算受影响的历史样本，而不是只扣减当前等待时间。
"""

from __future__ import annotations

from heartbeat_fd import (
    DetectorConfig,
    HeartbeatResult,
    PauseInterval,
    PhiFailureDetector,
)


def main() -> None:
    detector = PhiFailureDetector(
        DetectorConfig(window_size=10, min_sample_count=3, min_stddev_ns=1.0)
    )
    member = "node-a"

    # 基准心跳 + 4 个原始间隔（每个 100ns）。
    detector.register(member, generation=1, now_ns=0, seq=0)
    for seq, now in enumerate((100, 200, 300, 400), start=1):
        detector.heartbeat(member, generation=1, now_ns=now, seq=seq)

    before = detector.phi(member, now_ns=500)
    print("[迟报前] 查询 @500:")
    print(f"  ready={before.ready} phi={before.phi:.6f} "
          f"有效样本={before.valid_sample_count} "
          f"均值={before.mean_ns:.3f} 标准差={before.stddev_ns:.3f} "
          f"绑定修订={before.bound_revision}")

    # 迟报：暂停 [150, 250) 跨越 [100,200) 与 [200,300) 两个心跳间隔。
    rev = detector.report_pause(PauseInterval(150, 250))
    print(f"\n[补报暂停] PauseInterval(150, 250) -> 新修订号 {rev}（不扫描成员）")

    # 重复心跳：同代次旧序号，必须被忽略。
    dup = detector.heartbeat(member, generation=1, now_ns=500, seq=2)
    print(f"[重复心跳] seq=2 处理结果: {dup.value}（不会刷新最后心跳）")

    after = detector.phi(member, now_ns=500)
    print("\n[迟报后] 同一时刻再次查询 @500:")
    print(f"  ready={after.ready} phi={after.phi:.6f} "
          f"有效样本={after.valid_sample_count} "
          f"均值={after.mean_ns:.3f} 标准差={after.stddev_ns:.3f} "
          f"绑定修订={after.bound_revision}")
    print(f"  历史被扣={after.history_deducted_ns}ns "
          f"当前等待被扣={after.current_deducted_ns}ns "
          f"合计被扣={after.total_deducted_ns}ns "
          f"有效等待={after.current_effective_wait_ns}ns")
    print("\n结论：历史间隔 [100,200)、[200,300) 各被扣除 50ns，")
    print("有效样本由 [100,100,100,100] 变为 [100,50,50,100]，"
          "分值变化完全由有效时间与样本解释。")


if __name__ == "__main__":
    main()
