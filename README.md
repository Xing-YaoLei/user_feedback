# mailrelay · CODE-222 邮件中继调度模块

> 邮件中继一次把**同一封信**投给**一个目的域**的多位收件人，远端逐人返回
> 成功（2xx）、临时拒绝（4xx）或永久拒绝（5xx）。本项目在空目录中实现
> 中继侧的**调度模块**：输入信封、正文和可替换的投递接口，按各收件人自己
> 的等待时点重新组批，处理应答丢失与迟到的旧轮次回执，直到本次提交的
> 每位收件人都结清。

- 语言：Python 3.10+（开发与验证环境为 macOS + Python 3.14.5）
- 依赖：**仅标准库**，无需安装任何第三方包
- 验证入口（项目根目录）：

  ```bash
  python3 -B -m unittest discover -s tests -v
  ```

- 内置确定性演示：

  ```bash
  python3 -B -m mailrelay
  ```

---

## 1. 题面要求与实现对应

| 题面要求 | 实现位置 | 测试覆盖 |
| --- | --- | --- |
| 输入信封和正文 | `mailrelay/model.py`：`Envelope`、`MessageBody` | `tests/test_model.py`、`tests/test_delivery_flow.py` |
| 可替换的投递接口 | `mailrelay/delivery.py`：`DeliveryAdapter` 协议；`mailrelay/adapters.py`：`ScriptedDeliveryAdapter` | `tests/test_lost_and_late.py::TestAdapterContractEnforcement` |
| 一次投给一个目的域多位收件人，逐人返回三种结论 | `RelayScheduler.tick` 按信封顺序组一批，逐条处理 `ReceiptOutcome` | `test_delivery_flow.py` |
| 临时拒绝后按各地址的等待时点重新组批 | 回执 `retry_after` 优先，否则 `RetryPolicy` 退避；`Submission.schedule_temporary` 记录每个地址的 `next_due_at`；`tick` 只选已到期地址组新轮 | `tests/test_retry_batching.py` |
| 已结清地址从后续尝试退出 | 终态 `SUCCEEDED` / `PERMANENT_FAILED` 不进入 `due_addresses` | `test_retry_batching.py::test_settled_addresses_never_return_to_later_batches` |
| 一轮应答丢失时，只将尚未获终态的地址重新排队 | 整轮抛 `RoundResponseLost`/传输异常 → 本轮全部重排；结果缺条 → 仅缺失地址重排；已有回执的地址按结论处理 | `test_lost_and_late.py::TestWholeRoundLost` |
| 后到的旧尝试回执归到原本的收件人与轮次 | `Submission.ingest_late_receipt(LateReceipt)` 校验 `message_id + round_no + 地址∈该轮名单`，写入原 `RoundRecord.receipts`，标记 `late=True` | `test_lost_and_late.py::TestPartialLossAndLateAttribution` |
| 整封信状态可逐地址读取 | `Submission.address_view / address_views / snapshot`，返回含状态、等待时点、结清轮次、按轮次排序的回执时间线的 `AddressView` | 全部流程测试 |
| 正文沿用同一份 | `Submission.body` 只构造一次；每个 `DeliveryAttempt.body` 都是同一对象（`assertIs`） | `test_delivery_flow.py`、`test_retry_batching.py`、演示自检 |
| 直到本次提交的收件人都结清 | `Submission.settled`；`RelayScheduler.run_until_settled` 驱动到全结清 | 多个端到端测试 |
| 可控时钟/数据/适配器覆盖情形 | `FakeClock.advance` + 脚本适配器，零睡眠、可重复 | 全部测试；并发归档见 `tests/test_concurrency.py` |

---

## 2. 目录结构

```text
workspace/
├── README.md                  # 本使用说明
├── pyproject.toml             # 包元数据（无第三方依赖）
├── mailrelay/                 # 调度模块（清晰可调用的 Python 包入口）
│   ├── __init__.py            # 公共 API 导出
│   ├── __main__.py            # python3 -m mailrelay 演示入口
│   ├── demo.py                # 确定性端到端演示脚本
│   ├── model.py               # Envelope / MessageBody / Receipt / LateReceipt / 枚举
│   ├── clock.py               # Clock 协议、SystemClock、FakeClock
│   ├── delivery.py            # DeliveryAttempt 与 DeliveryAdapter 协议
│   ├── retry.py               # 等待时点策略（固定/指数退避/可调用）
│   ├── errors.py              # 异常类型
│   ├── records.py             # Submission 聚合根、RoundRecord、AddressView、事件流
│   ├── scheduler.py           # RelayScheduler / TickResult / relay_message
│   └── adapters.py            # ScriptedDeliveryAdapter 与回执构造简写
└── tests/                     # 可重复的本地断言（unittest，无外部依赖）
    ├── test_model.py
    ├── test_delivery_flow.py
    ├── test_retry_batching.py
    ├── test_lost_and_late.py
    ├── test_driver_lifecycle.py
    └── test_concurrency.py
```

---

## 3. 快速开始

### 3.1 最小示例（确定性时钟 + 脚本适配器）

```python
from mailrelay import (
    Envelope, MessageBody, FakeClock, RelayScheduler,
    ScriptedDeliveryAdapter, result, success, temporary, permanent,
)

clock = FakeClock(0.0)
adapter = ScriptedDeliveryAdapter([
    # 第 1 轮：alice 成功；bob 临时拒绝，30 秒后再试；carol 永久拒绝
    result(
        success("alice@example.com"),
        temporary("bob@example.com", retry_after=30.0),
        permanent("carol@example.com", code=550),
    ),
    result(success("bob@example.com")),   # t=30 时 bob 单独成批
])

scheduler = RelayScheduler(adapter, clock=clock)
submission = scheduler.submit(
    Envelope(sender="relay@example.com",
             recipients=["alice@example.com", "bob@example.com", "carol@example.com"]),
    MessageBody("这是同一封正文"),
    message_id="demo-001",
)

scheduler.tick(submission)          # 第 1 轮：三人同批
assert not submission.settled       # bob 还在等待自己的 30s 时点
clock.advance(30.0)                 # 可控时钟推进到 bob 的等待时点
scheduler.tick(submission)          # 第 2 轮：只有 bob
assert submission.settled

for view in submission.address_views():
    print(view.address, view.state.value, view.terminal_round_no)
```

也可以用一站式函数自动推进 `FakeClock` 跑完所有等待：

```python
from mailrelay import relay_message

submission = relay_message(
    Envelope("relay@example.com", ["a@example.com", "b@example.com"]),
    "正文（str 会按 UTF-8 包装为唯一的 MessageBody）",
    ScriptedDeliveryAdapter([result(success("a@example.com"), success("b@example.com"))]),
    message_id="one-shot",
)
print(submission.snapshot().counts())
```

### 3.2 接入真实投递接口

实现 `DeliveryAdapter` 协议即可（鸭子类型，无需继承）：

```python
from mailrelay import DeliveryAttempt, DeliveryResult, Receipt, ReceiptOutcome, RoundResponseLost

class SmtpDeliveryAdapter:
    def __init__(self, smtp_factory):
        self._smtp_factory = smtp_factory   # 例如返回一个已连接的 smtplib.SMTP

    def deliver(self, attempt: DeliveryAttempt) -> DeliveryResult:
        smtp = self._smtp_factory()
        try:
            # 一次 DATA 投递、逐 RCPT 读取应答；具体 SMTP 交互由适配层完成
            per_recipient = self._smtp_send(smtp, attempt)
            return DeliveryResult([
                Receipt(address=addr, outcome=outcome, code=code,
                        retry_after=retry_after)
                for addr, (outcome, code, retry_after) in per_recipient.items()
            ])
        except TimeoutError as exc:
            # 整轮应答丢失：调度器会把本轮地址重新排队
            raise RoundResponseLost(f"SMTP 应答超时: {exc}") from exc

    def close(self):
        ...  # 可选：回收连接；RelayScheduler 作为上下文管理器退出时调用
```

约定：

- 返回的每条 `Receipt` 对应 `attempt.recipients` 中的一个收件人；**允许缺条**，
  缺条即表示该收件人本轮应答丢失；
- 整轮拿不到应答时抛 `RoundResponseLost`（或任何 `Exception`，调度器都会
  按“一轮应答丢失”恢复）；传输契约错误可抛 `DeliveryError`；
- 不要在适配器内自行重试——组批与等待时点由调度器统一负责。

### 3.3 处理迟到的旧轮次回执

当某一轮应答丢失（适配器抛 `RoundResponseLost` 或结果中缺少该收件人）
后，调度器已把该地址重新排队；之后远端迟到的回执到达时，必须带上它
**原本**的 `message_id` 与 `round_no`：

```python
from mailrelay import LateReceipt, ReceiptOutcome

# 假设提交 "demo-001" 的第 1 轮中 dave@example.com 的应答当时丢失，
# 调度器随后可能已把 dave 放进第 2 轮；现在第 1 轮的旧回执才迟到：
recorded = scheduler.ingest_late_receipt(LateReceipt(
    message_id="demo-001",
    round_no=1,                 # 原始尝试轮次，而不是当前新轮次
    address="dave@example.com",
    outcome=ReceiptOutcome.SUCCESS,
    code=250,
    issued_at=clock.now() - 10,  # 可选：回执产生时点，用于旧临时拒绝的等待计算
))
assert recorded.round_no == 1 and recorded.late is True
assert submission.round(1).receipts["dave@example.com"] is recorded
```

迟到回执的状态语义（已在代码与测试中固定）：

1. 先校验提交、轮次存在且收件人属于该轮批名单，否则抛
   `UnknownRoundError` / `ReceiptAddressMismatchError`；
2. 回执**永远归档到原轮次记录**（`RoundRecord.receipts[address]`），
   并进入该地址按轮次排序的回执时间线；同一 `(轮次, 地址)` 重复送达
   幂等返回同一条记录；
3. 地址尚未结清时，旧回执直接驱动状态：成功/永久拒绝即结清并退出后续
   批次；临时拒绝按其 `retry_after`（相对回执产生时点）安排等待；
4. 地址已被**更晚轮次**的回执结清时，终态单调保持不变，旧回执仅作为
   原轮次证据留痕（事件 `late_receipt_superseded`），不会重开状态。

---

## 4. 状态模型与可读接口

### 4.1 逐地址状态机 `AddressState`

```text
PENDING ──tick 选中──▶ IN_FLIGHT ──收到成功──────▶ SUCCEEDED（终态）
   ▲                      │
   │                      ├──收到永久拒绝─────────▶ PERMANENT_FAILED（终态）
   │                      │
   │                      └──收到临时拒绝─────────▶ WAITING ──到达 next_due_at──┐
   │                                                                              │
   └────────── 轮次/单条应答丢失，重新排队（next_due_at=now+loss_retry_delay）◀──┘
```

- `SUCCEEDED`、`PERMANENT_FAILED` 为结清终态；
- `WAITING` 保存该地址**自己的** `next_due_at`；不同地址同一轮被临时拒绝后
  可以有不同等待时点，下一批只包含当前已到期的地址；
- `IN_FLIGHT` 是一次同步 `deliver` 调用期间的瞬态。

### 4.2 读取整封信状态

```python
submission.settled                       # bool：所有收件人均结清
submission.address_state("a@example.com")          # AddressState
submission.address_view("a@example.com")           # AddressView 快照
submission.address_views()                        # 按信封顺序的全部 AddressView
submission.snapshot()                             # SubmissionSnapshot（含计数）
submission.rounds                                 # 全部 RoundRecord（每轮批次+回执）
submission.round(1).receipts["a@example.com"]     # 归属于第 1 轮的回执（含迟到归档）
submission.events                                 # 只追加事件流（带序号/时钟时点）
submission.seconds_until_due()                    # 距下一个地址到期的秒数
```

`AddressView` 字段：`address, state, settled, next_due_at, attempt_count,
last_round_no, terminal_round_no, outcome, code, detail, receipts`
（`receipts` 为按 `(round_no, received_at)` 排序的 `RecordedReceipt` 元组，
每条都带 `round_no` 与 `late` 标记）。

`SubmissionSnapshot.counts()` 示例：

```python
{"total": 4, "succeeded": 3, "permanent_failed": 1,
 "waiting": 0, "pending": 0, "in_flight": 0, "rounds": 3, "settled": 1}
```

### 4.3 调度节拍与自动驱动

- `scheduler.tick(submission) -> TickResult`：一个节拍。选出所有到期的
  未结清地址（按信封顺序）组成**一个新轮次**，调用一次适配器并归集结果；
  没有到期地址时返回 `idle=True` 且不调用适配器。`TickResult` 含
  `round_numbers / settled_now / lost_rounds`。
- `scheduler.run_until_settled(submission, max_ticks=10_000)`：循环
  `tick`，并把时钟推进到 `seconds_until_due()`：
  - `FakeClock` 自带 `advance` → 零睡眠快进，测试/演示完全确定；
  - `SystemClock` → 真实 `time.sleep` 到下一时点；
  - 超过 `max_ticks` 抛 `RelayRunLimitError`，防止异常脚本无限重试。
- `RelayScheduler` 可管理多个 `message_id` 的提交；迟到回执按
  `LateReceipt.message_id` 路由。它是线程安全的（聚合根内 RLock），
  `ingest_late_receipt` 可并发调用；`with RelayScheduler(adapter) as s:`
  退出时调用适配器可选的 `close()` 回收资源。

### 4.4 时钟与重试策略

```python
from mailrelay import FakeClock, SystemClock, FixedDelay, ExponentialBackoff

clock = FakeClock(start=0.0)   # clock.advance(seconds)
policy = ExponentialBackoff(base_delay=1.0, factor=2.0, max_delay=300.0)
# 也可传 callable: lambda address, attempt, suggested: ...
scheduler = RelayScheduler(adapter, clock=clock, retry_policy=policy,
                           loss_retry_delay=0.0)
```

等待秒数解析顺序：**回执自带 `retry_after`（该地址的等待时点）> 注入策略
> （按第几次尝试）> 默认指数退避**。

---

## 5. 运行测试

```bash
# 项目根目录，题面指定的验证入口
python3 -B -m unittest discover -s tests -v

# 只跑某个文件 / 某个用例
python3 -B -m unittest tests.test_lost_and_late -v
python3 -B -m unittest tests.test_retry_batching.TestPerAddressWaitPointBatching.test_batches_form_at_each_address_own_due_time -v
```

当前套件共 **45 个测试用例**（运行约 0.05 秒，无网络、无真实睡眠、
无外部服务），覆盖：

1. 信封/正文/回执的校验、归一化与字符串结论兼容；
2. 一轮全员成功、混合三种结论、批次顺序、`DeliveryAttempt` 字段与正文同一性；
3. 不同 `retry_after` 时点下的分批边界（t=9 不动、t=10 只批 beta、
   t=15/25/30 的后续批次）、策略缺省、结清地址不再入批；
4. 整轮 `RoundResponseLost` 与内置 `TimeoutError` 的全量重排；
5. 部分丢失 + 迟到旧回执：归因原轮次、不污染新轮次、迟到终态在重批前
   结清并移出下一批、迟到临时拒绝按旧回执等待点排期、晚于新一轮结清时
   的 supersede 语义、适配器迟到队列排空模式、多提交路由、未知轮次/
   错收件人/重复幂等等边界；
6. `run_until_settled` 的时钟快进与 `max_ticks` 保护、`relay_message`
   一站式入口、上下文管理器与适配器 `close()` 回收；
7. 16 线程并发归档不同迟到回执、8 线程并发投递同一条回执的竞争场景
   （Barrier 同步，结果确定）；
8. 子进程执行 `python3 -B -m mailrelay` 的模块入口端到端断言。

> 测试中每个文件开头都把项目根目录插入 `sys.path`，因此从任意工作目录
> 以绝对路径发现测试也能导入 `mailrelay`。所有测试数据均为内存合成数据，
> 不向工作区外写临时文件。

---

## 6. 内置演示输出要点

`python3 -B -m mailrelay` 编排的场景与题面叙事一致：

- R1（t+0）：alice 250 成功；bob 451 `retry_after=30`；carol 451
  `retry_after=10`；dave 应答缺失（部分丢失，立即重排）；
- R2（t+10）：按等待时点成批 `[carol, dave]`（bob 的 30s 未到）：
  carol 550 永久拒绝；dave 451 `retry_after=20`；
- t+10 注入 **R1 中 dave 的迟到 250 回执** → 归档到第 1 轮（`late=True`），
  dave 以第 1 轮为结清轮次；
- R3（t+30）：仅 `[bob]` → 250；
- 最终计数 `succeeded=3, permanent_failed=1, rounds=3, settled=True`，
  且三轮 `DeliveryAttempt.body` 是同一个对象。

---

## 7. 设计边界说明

- 本模块聚焦**调度与回执归因**，不包含 SMTP 协议细节；真实投递通过
  `DeliveryAdapter` 接入（`smtplib`、邮件 API 均可）。
- 按题面“一个目的域的多位收件人”，`Envelope` 要求所有收件人同域
  （或显式声明一致的 `domain`），跨域提交会得到 `InvalidEnvelopeError`；
  多域场景请按域分别提交多个 `message_id`。
- 状态与历史全部保存在内存聚合根中；如需跨进程/重启恢复，可在
  `events` / `rounds` / `AddressView` 之上自行加持久化适配器
  （事件流已是天然的追加日志）。
- 不使用随机数与真实等待（除 `SystemClock` + `run_until_settled` 的
  生产路径外），所有时序断言都由 `FakeClock` 驱动，保证重复运行结果一致。
