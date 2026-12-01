# leasecoord — 持有缓存读租约时安全发布新代次

读多写少的协调对象：节点用本地缓存处理读请求，缓存值由**当前代次（generation）的读租约**授权。写请求到达后，协调端停止签发旧代次的新租约、通知所有旧租约持有者停止旧代次读取；只有当**全部持有者确认停用**，或**各自租约到达截止时间**后，新代次才公开成功。等待期间申请租约的节点会挂起，等本次发布确定后拿到**对应新代次**的租约。

本项目用纯 Python 标准库实现了一套**确定性、可重复**的协调端/读端接口，并用可控时钟与内存消息适配器完整演练题面的两轮剧本。

- Python：3.14（仅用标准库，3.10+ 亦可运行）
- 验证入口（项目根目录）：

  ```bash
  python3 -B -m unittest discover -s tests -v
  ```

- 模块演示入口：

  ```bash
  python3 -B -m leasecoord                 # 打印两轮剧本完整时间线
  python3 -B -m leasecoord --quiet         # 只打印两轮发布时刻与最终值
  python3 -B -m leasecoord --json          # 输出结构化 JSON 报告
  python3 -B -m leasecoord --ttl 10        # 自定义租约 TTL（虚拟秒）
  ```

---

## 1. 协议语义

```
代次 g（已发布，值不可变）
  └─ 租约 Lease(holder, generation=g, deadline=now+ttl)
       └─ 节点 ReadNode 缓存 (g, value, lease_id, deadline)，读请求命中本地缓存

写请求 submit_write(new_value)
  1. 开启发布轮次 pub，目标代次 g+1；快照此刻所有 g 代次 ACTIVE 租约 = 排空集合
  2. request_lease 不再签发 g 代次租约：新请求返回 LeaseWait，挂到本轮发布
  3. 通过 Notifier/Transport 向每个旧租约持有者发 RevocationNotice
  4. 持有者处理通知 → 本地缓存条目标记 revoked（停止旧代次读）→ 回 Ack
  5. 每个排空租约在以下任一条件满足时结清：
       - coordinator.acknowledge(lease_id) 收到确认（AckOutcome.RECORDED）
       - 时钟到达 deadline，pump/advance 将其置为 EXPIRED
  6. 排空集合全部结清 → 发布：current_generation = g+1、current_value = new_value，
     记录 publication_published（含时刻与原因 all_acked / all_expired /
     mixed_ack_and_expiry / no_holders）
  7. 所有 LeaseWait 以发布时刻为起点签发 g+1 代次租约并 resolve
```

迟到/重复 ack 永不报错、永不污染后续轮次：ack 按 `lease_id` 路由，每轮排空只跟踪自己的快照。对已过期租约的迟到确认返回 `LATE_AFTER_EXPIRY`，重复确认返回 `DUPLICATE`，未知租约返回 `UNKNOWN_LEASE`。

## 2. 目录结构

```
leasecoord/
  clock.py         # Clock 协议 + VirtualClock（可控时钟，时间只进不退）
  model.py         # Lease / LeaseGrant / LeaseWait / Publication / Event / 结果枚举
  transport.py     # InMemoryTransport：邮箱、链路断连、outbox/undelivered、重连刷出
  coordinator.py   # Coordinator：代次发布、租约签发、排空状态机、ack 裁决、事件日志
  reader.py        # ReadNode：缓存优先读、租约获取/挂起、通知处理、停用确认
  scenario.py      # run_two_round_scenario()：题面两轮剧本 + 报告 + 文本渲染
  __main__.py      # python3 -m leasecoord [--json|--quiet|--ttl]
tests/
  test_clock.py
  test_coordinator_protocol.py   # 各排空分支 / 迟到 ack / 适配器 / 读端缓存
  test_two_round_scenario.py     # 题面剧本的逐项断言（发布时刻、读取值、迟到 ack）
  test_entrypoint.py             # 子进程验证模块入口与 JSON 输出
examples/
  quickstart.py    # 最小可运行 API 示例
```

## 3. 编程接口

### 3.1 最小示例（无消息适配器，直接调用）

```python
from leasecoord import Coordinator, ReadNode, VirtualClock

clock = VirtualClock(0.0)
coord = Coordinator(clock=clock, initial_value="v0")

node = ReadNode("node-1", coord, transport=None, clock=clock)
node.acquire(ttl=10)          # 拿到 gen0 租约，缓存 v0
print(node.cached_read())    # "v0" —— 读请求走本地缓存

pub = coord.submit_write("v1")   # 开始第一轮发布，排空 node-1 的 gen0 租约
node.confirm_deactivation()      # 主动确认停用 → 全部结清 → 立即发布
print(pub.published_at)          # 0.0
print(coord.generation, coord.value)  # 1 'v1'

outcome = node.read()            # 旧缓存已 revoked，自动重新获取 gen1 租约
print(outcome.value)             # "v1"
```

运行：`python3 -B examples/quickstart.py`。

### 3.2 可控时钟 + 断连适配器（题面剧本的构造方式）

```python
from leasecoord import (
    Coordinator, ReadNode, InMemoryTransport, VirtualClock,
    run_two_round_scenario,
)

clock = VirtualClock(0.0)
net = InMemoryTransport(clock)
coord = Coordinator(clock=clock, initial_value="v0", notifier=net)
net.register("alice")
alice = ReadNode("alice", coord, net, clock)

alice.acquire(ttl=10)                 # gen0 租约，deadline=10
pub = coord.submit_write("v1")        # 通知经 net 投递到 alice 邮箱
alice.poll()                          # 处理 RevocationNotice，缓存置 revoked
alice.confirm_deactivation()          # ack 经 net 进入协调端邮箱
coord.drain_transport(net)            # 协调端处理 ack → 评估排空

net.disconnect("bob")                # 模拟另一持有者断连
# ... bob 的 ack 停在 net.outboxes["bob"]；clock.advance 到其 deadline 后发布
net.connect("bob")                    # 重连并刷出积压邮件 → 迟到 ack 被安全记录

# 或者直接运行完整剧本并拿到结构化报告：
report = run_two_round_scenario(ttl=10)
print(report.publish_times())         # {'round1': 10.0, 'round2': 21.0}
```

### 3.3 常用 API 速查

| 对象 | 关键方法/属性 | 说明 |
| --- | --- | --- |
| `VirtualClock` | `now()` / `advance(s)` / `advance_to(t)` | 确定性时钟 |
| `Coordinator` | `request_lease(holder, ttl=10)` | 返回 `LeaseGrant` 或 `LeaseWait`（发布等待中） |
| `Coordinator` | `submit_write(value)` | 开启新一轮发布；进行中再写抛 `PublicationInProgressError` |
| `Coordinator` | `acknowledge(lease_id, holder=None)` | 裁决确认，返回 `AckResult`（含 `AckOutcome`） |
| `Coordinator` | `advance(s)` / `pump()` | 推进时钟、处理截止过期、评估发布、兑现等待者 |
| `Coordinator` | `drain_transport(net)` | 处理适配器协调端邮箱中的 ack 信封 |
| `Coordinator` | `events` / `events_of(kind)` | 完整时间线事件（测试与审计用） |
| `ReadNode` | `acquire(ttl=10)` | 获取租约并把值装入缓存；等待中返回 `LeaseWait` |
| `ReadNode` | `cached_read()` | 纯缓存读；不可用返回 `CACHE_MISS` 哨兵 |
| `ReadNode` | `read()` | 缓存优先，未命中自动获取；返回 `ReadOutcome(status=...)` |
| `ReadNode` | `poll()` | 处理撤销通知并使对应缓存条目失效 |
| `ReadNode` | `confirm_deactivation()` | 确认停用（经 transport 发 ack，或直接回调协调端） |
| `InMemoryTransport` | `register/connect/disconnect` | 链路状态；断连时来信进 `undelivered`、去信进 `outbox` |
| `InMemoryTransport` | `poll_node(id)` / `poll_coordinator()` | 排空邮箱 |
| `run_two_round_scenario()` | 返回 `ScenarioReport` | 含 13 个检查点、两轮 `Publication`、ack 结果与事件 |

## 4. 题面两轮剧本与核对结果

`run_two_round_scenario()` 用整数虚拟秒（TTL=10s，边界精确）编排如下，断言见
`tests/test_two_round_scenario.py`：

| 虚拟时刻 | 事件 | 核对点 |
| --- | --- | --- |
| t=0 | Alice、Bob 持 gen0 租约（截止 10） | 两人缓存读均为 `v0` |
| t=1 | 第 1 轮写 `v1` 开始；停止签发旧代次租约；Carol 的新租约请求挂起 | 协调端仍公开 gen0/`v0`；发出 2 条撤销通知 |
| t=2 | Alice 处理通知并**主动确认** | Alice 缓存失效；第 1 轮仅剩 Bob |
| t=3 | Bob **断开**，通知已本地处理、ack 积压在 outbox | Bob 无 ack 到达协调端；租约仍 active |
| t=9 | 时钟推进到截止前 | 第 1 轮**未发布** |
| **t=10** | Bob 租约到达截止 → 排空满足 → **第 1 轮发布**（mixed） | `published_at=10.0`，gen1=`v1`；Carol 的挂起请求兑现为 gen1 租约（截止 20），读到 `v1` |
| t=11 | Alice 重新申请 gen1 租约（截止 21） | Alice 读到 `v1` |
| t=14 | 第 2 轮写 `v2` 开始；排空 Carol(截止20)、Alice(截止21)；Dave 请求挂起 | 尚未处理通知的 Carol/Alice 缓存仍命中 `v1` |
| **t=15** | Bob 重连，**gen0 的旧确认迟到**，正处在第 2 轮等待期 | 裁决 `late_after_expiry`（@15），事件记录 `current_publication=pub-0002`；第 2 轮不受影响 |
| t=16 | Carol **主动确认** gen1 | 第 2 轮仅剩 Alice |
| t=17 | Alice **断开**，gen1 ack 积压 | 第 2 轮仍未发布 |
| t=20 | 截止前 | 第 2 轮**未发布**；Dave 仍等待 |
| **t=21** | Alice 租约到达截止 → **第 2 轮发布**（mixed） | `published_at=21.0`，gen2=`v2`；Dave 兑现 gen2 租约（截止 31）读到 `v2` |
| t=22 | Alice 重连，其 gen1 ack 也成为迟到确认；四人全部申请 gen2 租约 | Alice 的 gen1 ack 裁决 `late_after_expiry@22`；Alice/Bob/Carol/Dave 缓存读全部为 `v2` |

ack 裁决序列固定为：
`recorded`（Alice gen0 @2）→ `late_after_expiry`（Bob gen0 @15）→
`recorded`（Carol gen1 @16）→ `late_after_expiry`（Alice gen1 @22）。

## 5. 测试

```bash
python3 -B -m unittest discover -s tests -v
```

共 40 个用例，全部不依赖网络/线程/真实时钟，可重复运行：

- `test_clock.py`：虚拟时钟推进、绝对时刻、禁止回退；
- `test_coordinator_protocol.py`：租约边界、四种排空原因（无持有者/全确认/全过期/混合）、
  等待者兑现新代次、并发写拒绝、未知/重复/迟到 ack 隔离、传输断连与重连刷出、
  读端缓存命中/过期重取/等待/直接确认；
- `test_two_round_scenario.py`：上表全部时刻与读取值的逐项断言、报告 JSON 可序列化与
  两次运行结果一致；
- `test_entrypoint.py`：子进程运行 `python3 -B -m leasecoord --json/--quiet/--help`。

## 6. 映射到真实系统

本实现把协议内核做成与 I/O 无关的确定性状态机，便于核对时序；落地时替换三个适配器即可：

1. `Clock` → `time.monotonic`（或带 TTL 的真实到期调度）；
2. `InMemoryTransport` → 节点间 RPC/消息总线（撤销通知与 ack 走可靠投递，断连/重连语义一致）；
3. `Coordinator.request_lease/submit_write/acknowledge/pump` → 协调服务（如 etcd/ZooKeeper/
   自研共识）的租约与代次存储；`ReadNode` 的缓存与失效逻辑可直接复用。

关键不变量在真实系统中同样成立：**发布切换只可能发生在排空集合全部结清之后**；
**发布后到达的旧代次 ack 只记录、不回滚**；**等待中的租约请求永远拿到发布后的新代次**。
