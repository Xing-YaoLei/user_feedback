# service_catalog — 带委托链的服务目录（CODE-231）

一个零第三方依赖的 Python 3 包，实现题面要求的委托登记语义：

- 服务目录把不同**服务前缀**分给各团队登记；
- 团队可以把**更小的范围**（更窄前缀 + 更短有效期）委托给值守小组；
- 值守小组/小组可以继续**缩小范围转委托**；
- 每个登记实例的有效范围必须满足**整条委托链**的前缀与有效期交集；
- 撤销中间一层委托后，其子树内所有实例（含转委托分支）**一起失效**；
- 上级**直接登记的同名服务**不受影响、仍可发现；
- 服务观察者收到**实际被移除的实例身份**（不会收到已经不存在的实例）；
- 旧小组重新获得授权时拿到的是**新的委托实例**，先前登记不会自动复活，必须由它**重新登记**。

验证入口（项目根目录）：

```bash
python3 -B -m unittest discover -s tests -v
```

可运行的端到端演示：

```bash
python3 -B -m service_catalog
```

环境：macOS + Python 3.14（代码仅使用标准库，Python 3.10+ 亦可运行）。

---

## 1. 核心模型

```
ServiceCatalog（门面）
├── Delegation 委托实例（链上的一个授权节点）
│     ├── id            委托实例 ID（登记必须绑定到某个实例）
│     ├── delegator     授予方（根层为 "catalog-root"）
│     ├── delegatee     被授予方（团队 / 值守小组 / 攻坚小组）
│     ├── prefix        本层获准的服务前缀（段边界匹配）
│     ├── valid_from / valid_until   本层有效期（半开区间 [from, until)）
│     └── parent_id     父委托实例；根分配为 None
├── Registration 服务实例登记
│     ├── id / service_name / prefix / endpoint
│     ├── authorization_id  绑定的委托实例（不是小组名！）
│     └── valid_from / valid_until    登记自身有效期
├── RemovalEvent / RemovedInstance / InstanceIdentity
│     └── 撤销或过期清扫时投递给观察者的“实际移除身份”
├── Clock 适配器：SystemClock（生产）/ FakeClock（测试与演示）
└── CatalogRepository 存储适配器：InMemoryRepository（默认，可替换）
```

关键不变量：

1. **逐层收窄**：子委托的前缀必须是父链每一层前缀的段级子前缀；子委托窗口必须落在父链每一层窗口内，否则抛出 `PrefixOutOfScope` / `ValidityOutOfScope`。
2. **登记受整条链约束**：`register(...)` 会把登记前缀与窗口对链上**所有**节点逐一校验；任一节点已撤销/过期则拒绝登记。
3. **撤销级联**：撤销委托 X 时，收集 X 及其全部后代委托，把其中仍为 `ACTIVE` 的登记置为 `REMOVED`，并在一个 `RemovalEvent` 中给出全部被移除身份；每个实例最多被移除/通知一次。
4. **分支隔离**：登记挂在具体委托节点上。撤销 G1 只影响 G1 子树；挂在 G0（上级自己的根授权）上的同名直登实例继续可发现。
5. **授权实例不可复用**：给同一小组的新授权生成新的 `Delegation.id`；旧登记仍指向旧 ID 且保持 `REMOVED`，只有针对新 ID 重新 `register` 才会回到目录。

### 前缀匹配规则

前缀按 `.` 或 `/` 分段，采用**段边界**包含：

- `Prefix("pay.").contains("pay.refund")` → `True`
- `Prefix("pay.").contains("pay/refund/retry")` → `True`
- `Prefix("pay.").contains("payment")` → `False`（`payment` 是另一个段）

时间区间为半开 `[valid_from, valid_until)`，边界时刻 `valid_until` 即失效；时间可传 `datetime`（naive 视为 UTC）或 ISO-8601 字符串（`...Z` 也支持）。

---

## 2. 快速开始

```python
from service_catalog import ServiceCatalog, FakeClock, SequentialIdGenerator, RecordingObserver

clock = FakeClock("2026-06-01T09:00:00Z")
catalog = ServiceCatalog(clock=clock, id_generator=SequentialIdGenerator())
catalog.add_observer(RecordingObserver())

# 1) 目录把 pay. 前缀分给支付团队（链的根层）
team_grant = catalog.assign_prefix(
    "payments-team", "pay.",
    valid_from="2026-01-01T00:00:00Z",
    valid_until="2026-12-31T23:59:59Z",
)

# 上级团队直接登记一个同名服务（挂在自己的根授权上）
catalog.register(
    team_grant, "refund-service", "https://refund-team.example:8080",
    prefix="pay.refund.", instance_id="reg-team-direct",
)

# 2) 团队把更小的 pay.refund. 委托给值守小组
oncall_grant = catalog.delegate(
    team_grant, "pay-oncall", "pay.refund.",
    valid_from="2026-01-01T00:00:00Z",
    valid_until="2026-09-30T23:59:59Z",
)

# 3) 值守小组“按委托实例”登记
old_inst = catalog.register(
    oncall_grant, "refund-service",
    "https://refund-oncall-old.example:8443",
    instance_id="reg-oncall-old",
)

# 4) 继续缩小范围转委托
squad_grant = catalog.sub_delegate(
    oncall_grant, "retry-squad", "pay.refund.retry.",
    valid_from="2026-01-01T00:00:00Z",
    valid_until="2026-08-31T23:59:59Z",
)
catalog.register(squad_grant, "retry-worker",
                 "https://retry-worker.example:9000")

# 5) 查询可调用端点
catalog.discover(service_name="refund-service")      # 两个同名实例
catalog.discover(prefix="pay.refund.")               # 该作用域子树全部端点
catalog.route("pay.refund.retry.queue.1")            # 最长前缀匹配路由

# 6) 撤销中间层 -> 级联失效 + 观察者拿到实际移除身份
event = catalog.revoke_delegation(oncall_grant)
print([i.instance_id for i in event.identities])
# ['reg-oncall-old', 'reg-worker']

catalog.discover(service_name="refund-service")
# 只剩上级直登的 reg-team-direct

# 7) 旧小组重新获权：新委托实例，旧登记不复活，必须重新登记
new_grant = catalog.delegate(
    team_grant, "pay-oncall", "pay.refund.",
    valid_from="2026-06-01T00:00:00Z",
    valid_until="2026-12-31T23:59:59Z",
)
catalog.register(new_grant, "refund-service",
                 "https://refund-oncall-new.example:8443",
                 instance_id="reg-oncall-new")
```

---

## 3. API 参考

### `ServiceCatalog(clock=None, repository=None, id_generator=None, observers=None)`

| 方法 | 说明 |
| --- | --- |
| `assign_prefix(team, prefix, *, valid_from=None, valid_until=None, now=None)` | 根前缀分配给团队，返回 `Delegation`（链第 0 层）。别名：`allocate_prefix` / `grant_prefix` |
| `grant_delegation(delegatee, prefix, *, delegator=None, parent=None, ...)` | 通用委托创建；`parent=None` 为根分配，传父委托（对象或 id）为收窄转委托 |
| `delegate(parent, delegatee, prefix, *, valid_from, valid_until, now)` | 在已有委托下创建更窄子委托。别名：`sub_delegate` / `delegate_scope` / `grant_sub_delegation` |
| `register(authorization, service_name, endpoint, *, prefix=None, valid_from=None, valid_until=None, instance_id=None, now=None)` | 按委托实例登记服务实例；`prefix` 缺省取委托前缀；返回 `Registration`。别名：`register_instance` / `register_service` / `add_instance` |
| `discover(prefix=None, service_name=None, *, now=None, include_inactive=False)` | 查询当前可调用端点（`list[CallableEndpoint]`，确定性排序）。前缀查询匹配“等于或更窄”的登记。别名：`query_endpoints` / `list_endpoints` / `find` |
| `route(lookup_prefix, *, now=None)` | 最长前缀匹配路由，返回覆盖查询键且前缀最深的存活端点 |
| `revoke_delegation(delegation, *, reason=..., now=None, notify=True)` | 撤销委托并级联失效子树实例，返回 `RemovalEvent`；重复撤销返回空事件且不重复通知。别名：`revoke` / `revoke_authorization` |
| `revoke_registration(registration, ...)` | 撤销单个实例并通知观察者 |
| `sweep_expired(now=None)` | 按可控时钟清扫有效链窗口已过的实例，发 `expired` 事件 |
| `add_observer(observer)` / `remove_observer(...)` | 订阅/退订；观察者可为带 `on_instances_removed(event)` 的对象或 `callback(event)` |
| `get_delegation(ref)` / `list_delegations()` / `get_registration(ref)` / `list_registrations()` | 审计与检视（含已撤销/已移除记录） |
| `removal_events` | 本目录产生过的全部移除事件元组 |

另有顶层别名类：`Catalog`、`ServiceRegistry`、`ServiceDirectory`、`Directory`；根目录还提供 `import catalog` 便捷模块。

### 观察者事件

```python
class RecordingObserver: ...   # tests / demos 用，收集 events 与 identities

def on_instances_removed(event: RemovalEvent):
    for identity in event.identities:   # tuple[InstanceIdentity]
        identity.instance_id            # 登记实例 ID
        identity.service_name
        identity.prefix
        identity.endpoint
    event.reason        # "delegation_revoked" | "registration_revoked" | "expired"
    event.source_id     # 触发撤销的委托/实例 id
```

也可以直接传 lambda：`catalog.add_observer(lambda event: ...)`。

### 时钟与适配器

- `FakeClock("2026-06-01T09:00:00Z")`：`now()` / `advance(days=...)` / `set(...)`，测试中推进时间即可覆盖过期场景。
- `SystemClock`：生产默认，UTC 墙钟。
- `SequentialIdGenerator()`：确定性 ID（`delegation-0001`、`registration-0001`…，按 kind 分别计数）；默认 `UuidIdGenerator`。
- `InMemoryRepository`：默认存储；实现 `CatalogRepository` 协议（`add/update/get/list` 两组对象）即可替换为文件或数据库适配器。

### 异常

`CatalogError` 基类；细分：`DelegationNotFound`、`DelegationRevoked`、`PrefixOutOfScope`（含 `requested_prefix/allowed_prefix`）、`ValidityOutOfScope`、`InvalidInterval`、`RegistrationNotFound`、`DuplicateRegistration` 等。

---

## 4. 目录结构

```
workspace/
├── service_catalog/            # 可调用 Python 包
│   ├── __init__.py              # 公开 API 与别名
│   ├── __main__.py              # python3 -m service_catalog 端到端演示
│   ├── clock.py                 # Clock 协议 / SystemClock / FakeClock
│   ├── scope.py                 # Prefix 段匹配 / TimeWindow 链交集
│   ├── ids.py                   # ID 生成器（UUID / 顺序）
│   ├── errors.py                # 异常层级
│   ├── model.py                 # Delegation / Registration / Event / Endpoint
│   ├── observer.py              # 观察者协议 / RecordingObserver / Hub
│   ├── repository.py            # 存储适配器协议 + 内存实现
│   └── catalog.py               # ServiceCatalog 门面与全部链语义
├── catalog.py                   # 顶层 import catalog 便捷别名
├── tests/                       # 可重复本地断言（unittest，零依赖）
│   ├── scenario.py              # 共享确定性链夹具
│   ├── test_scope.py            # 前缀/时间窗边界
│   ├── test_chain.py            # 逐层收窄校验 + 发现/路由
│   ├── test_revocation.py       # 中间层级联撤销 + 同名存活 + 幂等
│   ├── test_observers.py        # 观察者订阅/退订/事件载荷
│   ├── test_reauthorization.py  # 旧小组重新授权必须重新登记
│   ├── test_clock_expiry.py     # 可控时钟过期与清扫事件
│   └── test_entrypoint.py       # 公开入口 / 子进程演示 / 帮助
└── README.md
```

## 5. 测试覆盖的题面情形

- 前缀段边界（`pay.` 不覆盖 `payment`）与斜杠/点分隔；
- 每一层前缀与有效期收窄校验，越界在**委托创建**和**登记**两个时机都被拒绝；
- 三段链（根团队 → 值守小组 → 重试小组）的登记与发现；
- 撤销中间层后两个子树实例被移除、观察者拿到精确身份列表、事件只发一次；
- 上级根授权下直接登记的同名 `refund-service` 在撤销后仍可按服务名/前缀发现；
- 撤销根层则全链实例移除；单个登记撤销；重复撤销幂等；
- 观察者对象 / 回调 / 退订 / 事件序列化；
- 同一小组获得全新委托实例后旧登记不复活、旧委托上登记被拒、凭新委托重新登记后出现；
- `FakeClock` 推进触发时间过滤、半开边界、链层过期交集、`sweep_expired` 事件与去重；
- `python3 -B -m service_catalog` 子进程入口与 `import catalog` 别名。

运行：

```bash
python3 -B -m unittest discover -s tests -v
```

所有测试均为内存 + 可控时钟，不访问网络、不写工作区外的临时数据，可重复执行。
