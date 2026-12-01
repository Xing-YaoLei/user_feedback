# broker_redeliver — Broker 死信指定失败分支返投模块（CODE-223）

值班时按故障原因检索出一组死信投递记录，处理完根因后，**只对其中选中的那一条
失败订阅分支**发起补投。本模块用纯 Python 标准库实现，提供清晰的模块入口、
可替换的适配器、可控时钟，以及覆盖题面全部情形的本地断言。

- 运行环境：macOS + Python 3.14（代码仅使用标准库，3.10+ 即可运行）
- 验证入口：

```bash
python3 -B -m unittest discover -s tests -v
```

- 命令行演示：

```bash
python3 -B -m broker_redeliver demo
```

---

## 1. 需求与实现对照

| 题面要求 | 实现位置 | 对应测试 |
| --- | --- | --- |
| 按故障原因找到一组死信 | `RedeliveryService.find_dead_letters(cause=...)` / `InMemoryRecordStore.list_failed` | `tests/test_fanout_example.py::test_dead_letter_grouped_by_cause_returns_the_two_failed_branches` |
| 接收原投递记录、稳定订阅身份、本次返投请求 | `RedeliveryService.redeliver(record, subscription_id, RedeliveryRequest(...))` | `tests/test_fanout_example.py` 全部用例 |
| 按失败记录选择目标 | 校验 `record.is_failed` 与 `record.record_id`，以记录上的失败实例建关联 | `test_redeliver_selected_failed_branch_sends_exactly_one_specified_message` |
| 队列别名改动后仍能定位原订阅 | 路由锚点是稳定 `subscription_id`，经订阅目录取**当前**别名再解析队列；记录中的旧别名仅作快照 | `tests/test_alias_routing.py` |
| 原订阅已撤销，分别报告原因 | `RejectReason.SUBSCRIPTION_REVOKED` | `tests/test_guards.py::RevokedSubscriptionGuardTests` |
| 同一失败仍有自动重试在执行，分别报告原因 | `RejectReason.AUTO_RETRY_IN_PROGRESS`，按 `failure_id` + 可控时钟 TTL 判定 | `tests/test_guards.py::AutoRetryGuardTests` |
| 受理即留下关联回执 | 校验通过先落 `ACCEPTED` 回执（串联 request/记录/failure/订阅/新旧别名/下游消息），投递后更新为 `DISPATCHED` | 全部成功用例 + `test_validation.py::DispatchFailureTests` |
| 响应丢失后原请求可重试查询 | `request_id` 幂等短路；`query_receipt(request_id)`；`JsonReceiptStore` 跨实例恢复 | `tests/test_idempotency.py` |
| 一次发布三条分支、两条失败，选一条返投后下游只收到指定补发，其他分支按各自记录结算 | 录制 Broker 断言仅目标队列收到 1 条、其余队列 0 条、原记录状态不变、另一失败分支可独立返投 | `tests/test_fanout_example.py` |

---

## 2. 30 秒体验

```bash
# 完整场景脚本（三分支扇出 + 别名迁移 + 幂等重试 + 两类守卫原因）
python3 -B -m broker_redeliver demo

# 回执与发送日志落盘到工作区 .runtime/demo/，随后跨进程查询
python3 -B -m broker_redeliver demo --json-receipts
python3 -B -m broker_redeliver query \
  --receipts-file .runtime/demo/receipts.json \
  --request-id REQ-DEMO-0001
```

演示输出的关键结论：

```
[2] 按故障原因 DOWNSTREAM_TIMEOUT 命中 2 条死信：dr-notify-001, dr-settle-001
[3] 别名迁移 queue.notify.main -> queue.notify.v2（稳定身份 sub-notify-001 不变）
[4] REQ-DEMO-0001 -> 回执 RCPT-REQ-DEMO-0001
    路由: 快照别名 queue.notify.main -> 当前别名 queue.notify.v2 / q.notify.v2
[5] 同一 request_id 重试: duplicate=True，Broker 累计发送=1（不重复补发）
[6] q.risk.main 收到 0 条 | q.notify.v2 收到 1 条 | q.settle.main 收到 0 条
[7] subscription_revoked / auto_retry_in_progress 两类原因分别报告，零投递
```

---

## 3. Python API 快速上手

```python
from broker_redeliver import (
    build_world,
    RedeliveryRequest,
    RejectReason,
    JsonReceiptStore,
)

# 一步装配：记录仓库 / 订阅目录 / 队列注册表 / 自动重试表 / 录制 Broker / 回执存储 / 可控时钟
world = build_world()
service = world.service
scenario = world.scenario

# 1) 值班按故障原因拉出死信组
dead_letters = service.find_dead_letters(cause="DOWNSTREAM_TIMEOUT")
# -> [dr-notify-001（通知分支）, dr-settle-001（对账分支）]

# 2) 只选择“通知分支”那条失败记录
selected = next(r for r in dead_letters if r.record_id == "dr-notify-001")

# 3) 发起本次返投：原记录 + 稳定订阅身份 + 请求（request_id 是幂等键）
result = service.redeliver(
    record=selected,
    subscription_id="sub-notify-001",
    request=RedeliveryRequest(
        request_id="REQ-20261202-notify-001",
        reason="下游超时根因已修复，值班手动补投",
        actor="oncall-zhangsan",
    ),
)

if result.ok:
    print("返投成功，回执:", result.receipt.receipt_id)
    print("目标队列:", result.receipt.target_queue)
else:
    # 阻断时使用稳定原因码分别处理
    print("返投被拒绝:", result.reason.value, result.message)
```

响应丢失后的恢复：

```python
# 直接用原请求号查询关联回执
receipt = service.query_receipt("REQ-20261202-notify-001")

# 或用同一个 request_id 重发请求：命中幂等短路，返回原回执且不会二次投递
retry = service.redeliver(selected, "sub-notify-001", original_request)
assert retry.duplicate is True
```

需要跨进程/重启恢复时，把回执存储换成 JSON 文件适配器（原子写入）：

```python
from broker_redeliver import build_world, JsonReceiptStore

world = build_world(
    receipt_store=JsonReceiptStore(".runtime/receipts.json"),
    journal_path=".runtime/broker-journal.jsonl",  # 可选：录制每条实际发送
)
```

也可以按端口手工装配生产适配器（实现 `broker_redeliver.ports` 中的
`DeliveryRecordRepository`、`SubscriptionDirectory`、`QueueRegistry`、
`AutoRetryRegistry`、`RedeliveryPublisher`、`ReceiptRepository` 即可接入真实
Broker、数据库与重试调度器）。

---

## 4. 核心模型与处理流程

```
DeliveryRecord（原投递记录，不可变快照）
  ├─ record_id / publish_id / topic
  ├─ subscription_id        ← 稳定订阅身份（路由锚点，别名变更不变）
  ├─ queue_alias            ← 投递当时的别名快照（仅审计对照）
  ├─ status: delivered | failed
  └─ failure: FailureInfo(failure_id, cause, attempts, occurred_at)
        │
        ▼ 值班按 cause 检索死信组，选中一条失败记录
RedeliveryRequest(request_id【幂等键】, reason, actor)
        │
        ▼
RedeliveryService.redeliver(record, subscription_id, request)
  1. request_id 已有回执？ → 返回原回执（duplicate=True），不投递
  2. 身份一致性 / 记录必须是 failed
  3. 订阅目录按稳定 id 取当前订阅；已撤销 → SUBSCRIPTION_REVOKED
  4. 自动重试表按 failure_id 判定；执行中 → AUTO_RETRY_IN_PROGRESS
  5. 当前别名经队列注册表解析为物理目标；无法解析 → QUEUE_ALIAS_UNRESOLVED
  6. 落 ACCEPTED 关联回执（受理留痕）
  7. 向目标队列发送补发消息（链路信息写入 x-source-record-id 等 headers）
  8. 回执更新为 DISPATCHED / DISPATCH_FAILED
```

**关联回执 `RedeliveryReceipt`** 串联：`request_id`、`receipt_id`、
`publish_id`、`record_id`、`failure_id`、`subscription_id`、
`original_queue_alias`（旧快照）、`resolved_queue_alias`（当前解析）、
`target_queue`（物理队列）、Broker 消息 ID、状态与时间戳。

补发消息保留原始 payload，关联关系全部放在 `x-redelivery-*` /
`x-source-*` 请求头中，下游分支无需改造即可识别这是一次指定补发。

### 阻断原因码

| `RejectReason` | 含义 | 是否产生下游消息/回执 |
| --- | --- | --- |
| `record_not_found` | 按 ID 加载不到原投递记录（`redeliver_by_record_id`） | 否 |
| `record_not_failed` | 选中的记录不是失败死信（如已送达分支） | 否 |
| `subscription_id_mismatch` | 入参稳定身份与记录所属订阅不一致 | 否 |
| `subscription_not_found` | 稳定订阅在目录中不存在 | 否 |
| **`subscription_revoked`** | **原订阅已经撤销（题面情形一）** | 否 |
| **`auto_retry_in_progress`** | **同一失败实例仍有自动重试在执行（题面情形二）** | 否 |
| `queue_alias_unresolved` | 当前队列别名在注册表中无绑定 | 否 |
| `dispatch_failed` | 已受理但下游发送失败 | 保留 `DISPATCH_FAILED` 回执 |

校验有确定性优先级（身份/记录 → 订阅存在 → 撤销 → 自动重试 → 队列解析），
每个原因都有独立稳定码与中文说明，便于值班系统分别提示与后续处理。

---

## 5. 别名变更为什么不影响定位

路由**从不使用** `DeliveryRecord.queue_alias` 做实际投递；该字段只是投递时
快照。真实解析路径是：

```
record.subscription_id（稳定）
  → InMemorySubscriptionDirectory.get(id).queue_alias（当前别名）
  → InMemoryQueueRegistry.resolve(alias) → QueueTarget(alias, queue)
  → RecordingBroker.send(target, message)
```

测试 `test_alias_rename_routes_redelivery_to_new_alias` 模拟了完整迁移：
旧别名 `queue.notify.main` 绑定被摘除、订阅改挂 `queue.notify.v2`
（物理队列 `q.notify.v2`），而记录快照仍是旧别名；返投成功落到新队列，
回执同时记录 `original_queue_alias` 与 `resolved_queue_alias` 供审计。

---

## 6. 可控时钟与适配器

- `ControllableClock(start=...)`：固定起点，`advance(seconds=...)` / `set(...)`
  推进时间；服务与自动重试表共用同一时钟。自动重试租约支持 `ttl_seconds`，
  测试据此覆盖“30s 仍在执行 / 61s TTL 过期放行”，结果完全可重复。
- `RecordingBroker`：内存录制所有发送（`sent`、`messages_for(queue)`），
  可注入 `fail_with=BrokerDispatchError(...)` 模拟下游故障，可选
  `journal_path` 追加 JSONL 发送日志。
- `JsonReceiptStore`：原子写（临时文件 + `os.replace`），可在第二个服务
  实例中重新加载，用于验证重启后的回执查询与幂等。
- 所有测试临时目录均创建在 `tests/` 下（`tempfile.TemporaryDirectory(dir=...)`，
  用后即删）；CLI 的 JSON 演示数据写入工作区 `.runtime/`（已被 `.gitignore`
  忽略）。没有任何临时数据写到工作区之外。

---

## 7. 测试矩阵

```bash
python3 -B -m unittest discover -s tests -v
```

共 25 个用例，全部为本地、无外部依赖、可重复断言：

- `tests/test_fanout_example.py`（3）：死信按因分组；选一条返投的精确
  隔离断言（消息数/队列/头/载荷/原记录结算/回执查询）；另一失败分支独立返投。
- `tests/test_alias_routing.py`（2）：别名改名+物理队列迁移；仅别名串变化。
- `tests/test_guards.py`（5）：撤销原因；两类原因区分与优先级；同失败
  自动重试阻断；其他失败的重试不影响；显式结束放行；可控时钟 TTL 过期放行。
- `tests/test_idempotency.py`（4）：同 request_id 重试同回执不重复发；
  不同 request_id 视为新返投；撤销后重试仍返回原回执；JSON 回执+日志
  跨实例恢复且日志只有一条。
- `tests/test_validation.py`（6）：记录不存在/非失败/身份不一致/订阅不存在/
  别名无法解析；投递失败保留失败回执；时钟时间戳。
- `tests/test_cli.py`（3）：`demo` 输出关键内容；子进程执行
  `python3 -B -m broker_redeliver demo`；`--json-receipts` + `query` 子命令
  端到端与缺失请求退出码。

也可以直接运行单个模块：

```bash
python3 -B -m unittest tests.test_fanout_example -v
```

---

## 8. 目录结构

```
workspace/
├── README.md                     # 本说明
├── .gitignore
├── broker_redeliver/             # 可调用 Python 模块包
│   ├── __init__.py               # 公共 API 导出
│   ├── __main__.py               # python3 -m broker_redeliver 入口
│   ├── cli.py                    # demo / query 命令行
│   ├── domain.py                 # 领域模型、枚举、稳定原因码、回执序列化
│   ├── clock.py                  # Clock / SystemClock / ControllableClock
│   ├── ports.py                  # 仓储/目录/重试/发布/回执端口协议
│   ├── memory.py                 # 内存适配器 + RecordingBroker
│   ├── json_store.py             # JSON 文件回执存储（原子写）
│   ├── service.py                # RedeliveryService 返投核心
│   └── factory.py                # build_world 与三分支题面场景播种
└── tests/
    ├── support.py                # 测试路径引导与固定世界装配
    ├── test_fanout_example.py
    ├── test_alias_routing.py
    ├── test_guards.py
    ├── test_idempotency.py
    ├── test_validation.py
    └── test_cli.py
```

## 9. 接入真实环境的边界

本仓库提供的是经过完整断言验证的**模块与参考适配器**：核心服务只依赖
`ports.py` 中的六个端口，接入真实 Broker（如 RabbitMQ/Kafka）、死信库、
订阅表与自动重试调度器时，只需用生产实现替换 `build_world` 中的内存适配器，
服务的校验顺序、原因码、幂等回执与关联链路语义保持不变。幂等键
`request_id` 应由调用方（值班工单/返投请求流水）生成并在响应丢失重试时保持不变。
