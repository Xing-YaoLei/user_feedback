# bus_sampling — 总线侧抽样订阅

诊断消费者接入总线时，按窗口（一分钟）从全部上报事件中抽取固定数量的样本，
同时保证“出现过就至少留一条”的告警类别不被高频噪声冲掉。

## 需求对照

| 要求 | 实现 |
| --- | --- |
| 每分钟最多 20 条 | `SubscriptionConfig.total_seats`，默认 20；每个窗口最多投递这么多条 |
| 出现过的告警类别至少留一条 | `reserved={"alarm": 1, ...}` 保底席位，按类别独立计算 |
| 给定总席位、各类别保底和一个固定种子 | `SamplingSubscription(total_seats=…, reserved=…, seed=…)` |
| 保底之和在建订阅时校验 | `SubscriptionConfig.__post_init__`，超过总席位抛 `QuotaError` |
| 类别内先按种子和事件标识确定稳定名次 | `bus_sampling.hashing.rank_key(seed, event_id)` → 16 位十六进制 |
| 实际占不到的保底席位由剩余候选竞争 | 未填满的保底名额自动回到全局竞争池 |
| 重复上报沿用同一事件的类别和身份 | 同一 `event_id` 视为同一事件；类别/身份不一致抛 `ConflictingReportError` |
| 封口由上游明示 | 只有 `seal()` / `seal_window()` 才会生成投递并交给订阅者 |
| 订阅者拿到样本再继续消费 | `Subscriber.on_delivery(delivery)` 返回它本次消费掉的样本 |
| 封口前无需缓存整窗正文 | 只有当前占席的事件保留 payload，最多 `total_seats` 份 |
| 同一窗口不同到达顺序，最终名单一致 | 选择是“不同事件集合 + 固定名次”的纯函数；测试用随机分批/乱序验证 |

## 快速开始

```bash
python3 -B -m bus_sampling            # 可运行的端到端示例
python3 -B -m unittest discover -s tests -v
```

环境：macOS，Python 3.14（代码只用标准库，无第三方依赖）。

```python
from bus_sampling import Event, ManualClock, SamplingSubscription, CollectingSubscriber

sub = SamplingSubscription(
    total_seats=20,                    # 每分钟最多 20 条
    reserved={"alarm": 2, "security": 1},
    seed=20261202,
    clock=ManualClock(),               # 可注入时钟，只影响时间戳
)
subscriber = CollectingSubscriber()
sub.set_consumer(subscriber)

for item in events:                    # 上游分批上报，顺序任意
    sub.report("2026-12-02T09:00", Event(item.id, item.category, item.source_id, item.body))

delivery = sub.seal_window("2026-12-02T09:00")   # 上游明示封口
for sample in delivery.samples:                  # 已按名次排好序
    print(sample.seat, sample.category, sample.event_id)
print(subscriber.consumed_ids)                   # 订阅者随后继续消费
```

## 选择规则

1. 每个事件的名次键是 `blake2b(b"bus-sampling/rank/v1" | seed | event_id)` 的
   16 位十六进制串。只依赖 `(seed, event_id)`，与到达顺序、批次切分、时钟无关；
   同分时用 `event_id` 兜底，仍是全序。
2. 先分配保底：每个配置了 `reserved` 的类别，取该类名次最好的前 N 个事件。
   如果该类别在这一窗口里根本没有那么多不同事件，剩余名额直接作废并回池。
3. 再把所有剩余席位（包括没人认领的保底名额和一开始就没保底的席位）交给全体
   未入选事件按名次竞争，不区分类别。
4. 封口时按名次输出；`Sample.seat` 标明这一条是靠保底还是靠竞争进来的。

因此最终名单只由“窗口内不同事件的集合”决定。同一批事件无论一次投递、逐条投递、
乱序投递还是分批乱序投递，封口结果都相同（见 `tests/test_order_independence.py`
与 `tests/test_integration.py`）。

## 重复上报

- 同一 `event_id` 重复上报不产生第二个候选，也不会多占一个席位；
  `ReportResult.duplicate` 为 `True`，`WindowStats.duplicate_reports` 计数。
- 类别与身份（`Event.identity`，默认取 `event_id`）必须保持一致，
  否则抛 `ConflictingReportError`——一个 id 不能中途改变含义。
- 重复上报可以携带更新的 payload；只有占着席位的事件才会保留它。

## 内存

`SamplingWindow` 对每个不同事件只保留名次键、类别、身份等少量字段；payload 只
跟随“当前占席”的事件，因此一个窗口常驻的正文最多 `total_seats` 份，而不是整窗。
事件被更好的名次挤出时 payload 随之释放。`WindowStats.retained_payloads` 可直接
断言这一点。

## 模块入口

| 名称 | 作用 |
| --- | --- |
| `bus_sampling.SamplingSubscription` | 面向消费者的订阅：建订阅、开窗口、上报、封口、投递 |
| `bus_sampling.SamplingWindow` | 单窗口累积器，可独立使用 |
| `bus_sampling.SubscriptionConfig` | 总席位 / 保底 / 种子，构造时校验 |
| `bus_sampling.Event` / `Sample` / `Delivery` | 跨边界的数据 |
| `bus_sampling.InMemoryBus` | 本地适配器，可显式控制批次（`send` / `flush` / `seal`） |
| `bus_sampling.CollectingSubscriber` / `JsonLinesSink` | 两种订阅者实现 |
| `bus_sampling.ManualClock` / `SystemClock` | 可控时钟 |

错误类型见 `bus_sampling.errors`：`QuotaError`、`ConflictingReportError`、
`WindowClosedError`、`UnknownCategoryError`、`UnknownWindowError`。

默认情况下未在 `reserved` 中出现的类别不报错，只参与竞争，这样线上新增类别不会
打断接入；若希望 `reserved` 必须穷举，可传 `strict_categories=True`。

## 测试

`python3 -B -m unittest discover -s tests -v` 覆盖：保底校验、保底与竞争的交互、
保底名额回池、重复上报与身份冲突、封口前后行为、payload 保留上限、随机分批乱序的
一致性，以及题面场景的端到端用例。`tests/support.py` 中的临时目录建在
`tests/` 下，运行结束即清理，所有临时数据都留在本次工作区内。
