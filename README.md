# 成员心跳累积故障检测（支持迟报本地暂停）

纯标准库实现的 Phi Accrual 风格累积故障检测模块。输入可信的本地单调纳秒
时刻、成员代次（generation）与代次内递增心跳序号；支持调用方补报所有成员
共享的本地暂停区间，暂停迟报后会重算受影响的历史样本，而不是只扣减当前
等待时间。

## 目录结构

```
heartbeat_fd/
    __init__.py     # 模块实现：PhiFailureDetector / DetectorConfig /
                    # PauseInterval / QueryResult / HeartbeatResult
    demo.py         # 可运行演示：迟报暂停 + 重复心跳交错场景
tests/
    test_heartbeat_fd.py   # 25 个 unittest 用例（含手算期望值与独立重算交叉验证）
```

## 运行测试

在项目根目录执行统一入口：

```bash
python3 -m unittest discover -s tests -v
```

断言失败时进程以非零码退出。测试只使用进程内合成数据与直接驱动检测器的
调用方适配器，不需要任何外部服务，也不产生临时文件。

隔离模式（`python3 -I`）不会把当前目录加入 `sys.path`，需显式指定模块路径：

```bash
PYTHONPATH=. python3 -I -m unittest discover -s tests -v
```

## 运行演示

```bash
python3 -m heartbeat_fd.demo
```

## 模块入口与用法

```python
from heartbeat_fd import (
    PhiFailureDetector, DetectorConfig, PauseInterval,
)

detector = PhiFailureDetector(
    DetectorConfig(window_size=1000, min_sample_count=3, min_stddev_ns=1.0)
)

# 1) 注册成员（首个心跳只建立基准，不产生间隔）
detector.register("node-1", generation=1, now_ns=0, seq=0)

# 2) 上报心跳：旧代次、重复/回退序号一律忽略，不刷新最后心跳
detector.heartbeat("node-1", generation=1, now_ns=100, seq=1)

# 3) 随时补报所有成员共享的本地暂停（半开区间 [start, end)，单位纳秒）；
#    交叠区间先取并集，且只更新全局暂停账本，不扫描任何成员。
detector.report_pause(PauseInterval(150, 250))

# 4) 查询：绑定并返回一个暂停修订号（QueryResult.bound_revision）
result = detector.phi("node-1", now_ns=500)
```

## 语义要点

1. **原始间隔保留**：每个成员按代次保留最近 `window_size` 条原始心跳间隔，
   以绝对时间区间 `[start, end)` 存储，使暂停迟报后可以重算历史样本。
2. **暂停修订与懒重算**：每次暂停并集实际变化产生新修订号。查询时读取账本
   不可变快照，仅对被查询成员把落后修订的暂停增量应用到其窗口内全部历史
   间隔和当前等待时长；补报暂停的成本与成员数量无关。
3. **零有效间隔剔除**：有效间隔 = 原始时长 − 暂停交叠时长；有效时长为零的
   间隔不参与统计。
4. **Phi 计算**：有效样本达到 `min_sample_count` 后，用有效间隔的**总体**
   均值与**总体**标准差（标准差采用 `min_stddev_ns` 下限）计算正态分布
   上尾概率 `p = 0.5 * erfc(z / sqrt(2))`，`phi = -log10(p)` 并封顶 16；
   `erfc` 下溢时尾概率记 0、phi 取封顶值，任何路径都不会返回 NaN 或无穷；
   样本不足时 `ready=False`、`phi=None`。
5. **成员重启**：更大的代次视为重启，清空旧样本重新累积；重启前已存在的
   暂停不会被误记为迟报而漏算。
6. **QueryResult 字段**：当前分值 `phi`、有效样本数 `valid_sample_count`、
   当前等待/历史间隔的被扣时长（`current_deducted_ns`、
   `history_deducted_ns`、`total_deducted_ns`）、原始与有效等待时长、
   均值/标准差/尾概率，以及绑定的暂停修订号。
