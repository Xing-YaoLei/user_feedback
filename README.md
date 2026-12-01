# 设备总线投递模块（device_bus）

设备总线上有两类消息：

- **状态更新**（`StatusUpdate`）：同一设备连续上报的状态可以合并；
- **控制指令**（`ControlCommand`）：屏障消息，遇到它必须保留指令前最后一个
  状态，并保证状态先出队、指令按原顺序随后发出。

本模块在空工作区中实现，仅依赖 Python 3.14 标准库，时钟可注入，因此所有
时序情形都可以在测试中确定性复现。

## 语义

1. 订阅者开启合并后，每台设备的等待上限从**首个待发状态**开始计算；窗口内
   后来的更新只能替换值，不会延长截止时间。
2. 控制指令先促使该设备已积攒的状态立即到期出队，再按原顺序发指令本身。
3. 若订阅背压导致前一段还没真正发出，指令之后到达的状态会**另起一个状态段**
   继续单独累积，不会跨指令合并。
4. 其他设备仍按自己的时点推进：一台设备的队头被背压卡住，不阻塞其他设备
   已到期段的释放。
5. 全局释放顺序按 `(到期时刻, 全局入队序号)` 确定；调用方借助给定时钟即可
   核对每次释放的内容和顺序（见 `DeliveryBus.release_log` 与 `Release`）。

## 目录结构

```
device_bus/
    __init__.py    # 公开 API
    messages.py    # Message / StatusUpdate / ControlCommand
    clock.py       # Clock 协议、VirtualClock、SystemClock
    sink.py        # Sink 协议、RecordingSink
    bus.py         # DeliveryBus、Release（核心调度）
tests/             # unittest 断言，可重复本地运行
demo_usage.py      # 可运行示例
```

## 使用

```python
from device_bus import (
    ControlCommand, DeliveryBus, RecordingSink,
    StatusUpdate, VirtualClock,
)

clock = VirtualClock()
sink = RecordingSink()
bus = DeliveryBus(sink, clock=clock, coalesce_window=5.0)

bus.publish(StatusUpdate("dev-1", value=1))
bus.publish(StatusUpdate("dev-1", value=2))   # 窗口内只替换值
bus.publish(ControlCommand("dev-1", command="stop"))  # 屏障：先冲掉状态

bus.advance(5.0)  # 推进时钟并释放到期段
# sink.released -> [StatusUpdate(dev-1, value=2, seq=1),
#                   ControlCommand(dev-1, command='stop', seq=2)]
```

背压由出口控制：`Sink.deliver` 返回 `False` 时消息保留在队头，下一次
`bus.pump()` 重试；`RecordingSink(backpressured=True)` 可直接复现该情形。

也可以直接运行示例：

```bash
python3 -B demo_usage.py
```

## 运行测试

项目根目录的验证入口：

```bash
python3 -B -m unittest discover -s tests -v
```
