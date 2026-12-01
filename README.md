# 延迟发布：提交时锁定 vs 到期时选目标

`delayed_publish` 是一个不依赖第三方库的 Python 模块，用于「到点前路由可能变化」的延迟通知发布。

核心难点是同一个队列名可能被删除后重建。模块把 **队列名** 与 **队列实例** 分开表示
（`QueueRef(name, instance_id)`），于是：

* `LOCK_AT_SUBMIT`（提交时锁定）：登记时解析路由并捕获当时的**实例**。到点只投递到这个实例；
  若它已被删除，结果为 `LOCKED_TARGET_LOST`，`locked_target` 明确指出失效的原目标——
  即使同名队列已重建也不会误投。
* `RESOLVE_AT_DUE`（到期时选目标）：登记时不解析路由。到点时再解析，因此会跟随改路由；
  若路由或队列此时不可用，结果为 `TARGET_UNAVAILABLE`。

## 安装 / 运行

无第三方依赖，Python 3.10+（开发环境为 macOS + Python 3.14）。

```bash
# 测试（项目根目录的验证入口）
python3 -B -m unittest discover -s tests -v

# 可运行的场景演示
python3 -B -m delayed_publish                  # 端到端走查
python3 -B examples/scenario.py --scenario recreate
python3 -B examples/scenario.py --scenario reroute
python3 -B examples/scenario.py --scenario cancel-before-due
```

## 快速使用

```python
from delayed_publish import DelayedPublisher, InMemoryBroker, ManualClock

clock = ManualClock(start=0)
broker = InMemoryBroker()
broker.create_queue("ops")
broker.route("alerts", "ops")

pub = DelayedPublisher(clock, broker)
pub.schedule("n1", route="alerts", payload={"text": "hi"}, delay=60,
             target_mode="lock_at_submit")
pub.schedule("n2", route="alerts", payload={"text": "hi"}, delay=60,
             target_mode="resolve_at_due")

broker.delete_queue("ops")
broker.recreate_queue("ops")          # 同名重建，新的 instance_id

pub.advance(seconds=60)
pub.get("n1").status                  # NotificationStatus.LOCKED_TARGET_LOST
pub.get("n2").receipt.destination     # 新实例，真实投递目的地
```

## API

`DelayedPublisher(clock, broker)`

| 方法 | 说明 |
| --- | --- |
| `schedule(id, *, route, payload=None, delay=None, due_at=None, target_mode=...)` | 登记。`delay` 与 `due_at` 二选一。`lock_at_submit` 时路由不可用会立即抛 `TargetUnavailableError`（快速失败，不登记不可投递的通知）。返回 pending 快照。 |
| `schedule_many({id: kwargs, ...})` | 在同一把锁下批量登记。 |
| `get(id)` | 当前或已保留的结果；未知 id 抛 `UnknownNotificationError`。 |
| `pending()` | 按登记顺序返回未结算的通知。 |
| `cancel(id, *, reason=None)` | 取消。成功返回 `accepted=True`；若已终态则 `accepted=False` 且**原样返回已记录结果**。 |
| `advance(*, seconds=None, to=None)` | 推进时钟并结算所有 `due_at <= now` 的通知，按登记顺序处理。重复调用幂等。`AdvanceReport.processed` 只含本次新结算的项。 |

适配器协议（可自行替换）：

```python
class Clock(Protocol):
    def now(self) -> int: ...

class TargetResolver(Protocol):
    def resolve(self, route: str) -> QueueRef: ...
    def is_live(self, ref: QueueRef) -> bool: ...
    def publish(self, ref: QueueRef, notification_id: str, payload: object) -> PublishAck: ...
```

## 状态

| 状态 | 含义 |
| --- | --- |
| `PENDING` | 等待到期 |
| `DELIVERED` | 已投递，`receipt` 记录真实目的地实例 |
| `CANCELLED` | 在投递前被取消 |
| `LOCKED_TARGET_LOST` | 提交时锁定的实例已消失（即便同名队列已重建） |
| `TARGET_UNAVAILABLE` | 到点时无法把路由解析到可用队列 |

每个 `NotificationResult` 都带 `accepted_action`（`"cancel"` 或 `"advance"`），
它就是先被模块接受、并因此决定结果的动作。

## 取消与时钟推进同时到达

`cancel()` 与 `advance()` 走同一个接受点（进程内由一把可重入锁串行化）。
先被接受的动作固定结果，后到的调用被拒绝但不改变记录，并返回该记录：

```python
pub.advance(to=60)                 # 先到：投递
retry = pub.cancel("n1")
retry.accepted                     # False
retry.result.status                # DELIVERED —— 即已记录的结果
pub.get("n1") == retry.result      # True，可反复查询
```

## 测试布局

* `tests/support.py` —— 共享夹具与断言（始终核对状态、真实目的地实例与回执）。
* `tests/test_target_binding.py` —— 两种模式、改路由、删除/同名重建、合并场景。
* `tests/test_cancel_and_advance.py` —— 先取消/先推进、同一时刻两种顺序、重试查询。
* `tests/test_contract.py` —— 保留结果、回执内容、终态不可变。
* `tests/test_validation.py` —— 参数校验、登记顺序、时钟与 broker 适配器。
* `tests/test_concurrency.py` —— 多线程竞争下「只有一个动作胜出」。

所有测试只用可控时钟与内存 broker，不读真实时间、不写工作区之外的文件。
