"""设备总线投递模块的可运行示例。

运行方式（在项目根目录）：

    python3 -B demo_usage.py

示例用可控的虚拟时钟演示：状态合并、控制指令屏障、背压下指令后状态
单独累积、多设备互不干扰。
"""

from device_bus import (
    ControlCommand,
    DeliveryBus,
    RecordingSink,
    StatusUpdate,
    VirtualClock,
)


def main() -> None:
    clock = VirtualClock()
    sink = RecordingSink()
    # 每台设备的状态合并窗口为 5 个时钟单位。
    bus = DeliveryBus(sink, clock=clock, coalesce_window=5.0)

    # 1) 设备 d1 连续上报三个状态，窗口内只应留下最后一个值。
    bus.publish(StatusUpdate("d1", value="a"))
    bus.publish(StatusUpdate("d1", value="b"))
    bus.publish(StatusUpdate("d1", value="c"))

    # 2) 指令到达：先把 d1 已积攒的状态压到立即到期，指令排在其后。
    bus.publish(ControlCommand("d1", command="stop"))

    # 3) 背压打开：屏障前的状态发不出去；指令之后到达的状态必须另起一段。
    sink.backpressured = True
    bus.publish(StatusUpdate("d1", value="d"))
    bus.publish(StatusUpdate("d1", value="e"))
    print("背压下 pump 的释放数:", len(bus.pump()))  # 0
    print("d1 积压段数:", bus.pending_count("d1"))  # 3：状态段/指令/新状态段

    # 4) 另一台设备 d2 按自己的时点推进，不受 d1 背压影响。
    bus.publish(StatusUpdate("d2", value="x"))
    sink.backpressured = False
    released = bus.pump()
    print("恢复后本轮释放:")
    for item in released:
        print(f"  t={item.at} {item.device_id} {item.kind}: "
              f"{item.message}")

    # 5) 时钟走到合并窗口之外，d1 指令后的状态段到期，单独发出最后值 e。
    rest = bus.advance(5.0)
    print("窗口到期后释放:")
    for item in rest:
        print(f"  t={item.at} {item.device_id} {item.kind}: "
              f"{item.message}")

    print("最终 sink 收到的消息顺序:")
    for msg in sink.released:
        print(" ", msg)


if __name__ == "__main__":
    main()
