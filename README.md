# 总线订阅投递层

发布结构化正文，订阅方按字段相等规则订阅，平台按订阅方配置可读取的字段路径；
投递在**领取时**按当次策略版本筛选并裁剪正文视图。

## 语义

- **订阅规则**：`Subscription` = 若干 `Clause` 的 OR；`Clause` = 若干 `FieldCondition`（字段相等）的 AND。
- **参与匹配的前提**：子句引用的路径必须在正文中**全部存在**且对订阅方**全部可见**，
  否则该子句整体退出匹配；其余独立子句仍可命中。
- **可见性**：路径本身被列出，或其某个祖先路径被列出，即视为可见（`meta` 可见 ⇒ `meta.region` 可见）。
- **策略版本**：`PolicyStore` 只增不改、版本号严格递增。发布只入积压，不筛选；
  初次投递与失败/租约过期后的重投，都以**当次领取**快照的版本筛选并生成视图，
  同一次领取内所有投递沿用同一版本。
- **视图裁剪**：`Delivery.view` 只包含领取时版本允许读取且正文中存在的路径（深拷贝，互不影响）。
- **租约**：领取即建立租约（`lease_ttl` 秒，由注入时钟判定）；`ack` 确认出队，
  `fail` 或租约过期使记录回到积压，等待下一次领取按届时版本重新评估。

## 模块

| 模块 | 内容 |
| --- | --- |
| `bus.policy` | `FieldCondition` / `Clause` / `Subscription` / `PolicyVersion` / `PolicyStore` |
| `bus.matching` | `lookup` / `is_visible` / `record_matches` / `build_view` 等纯函数 |
| `bus.broker` | `Broker`（publish / claim / ack / fail）、`Claim` / `Delivery` / `ClaimError` |
| `bus.clock` | `Clock` 协议、`SystemClock`、`ManualClock`（测试用） |

## 快速开始

```python
from bus import Broker, PolicyStore, PolicyVersion, Subscription, Clause

policies = PolicyStore()
policies.register(PolicyVersion(
    version=1,
    subscriptions=(Subscription("alice", (
        Clause.of(("kind", "order")),   # 独立规则一
        Clause.of(("region", "eu")),    # 独立规则二
    )),),
    visible_fields={"alice": frozenset({"kind", "region", "payload.amount"})},
))

broker = Broker(policies, lease_ttl=30.0)
broker.publish({"kind": "order", "region": "cn", "secret": "x",
                "payload": {"amount": 5}})

claim = broker.claim("alice")          # 快照当前版本，筛选 + 裁剪
for d in claim.deliveries:
    print(d.view)                      # {"kind": "order", "region": "cn",
                                       #  "payload": {"amount": 5}} —— secret 被裁掉
    broker.ack(claim.token, d.record_id)
# 失败重投：broker.fail(claim.token, rid)，或租约过期后自动回到积压；
# 下一次 claim 按届时最新版本重新筛选与裁剪。
```

测试中用 `ManualClock` 控制时间推进，覆盖租约过期重投：

```python
from bus import Broker, ManualClock
clock = ManualClock()
broker = Broker(policies, clock=clock, lease_ttl=10.0)
clock.advance(11.0)  # 租约过期，记录回到积压
```

## 验证

```sh
python3 -B -m unittest discover -s tests -v
```

- `tests/test_matching.py`：路径查找、可见性、子句参与匹配、视图裁剪
- `tests/test_broker.py`：领取/确认/失败/租约过期、令牌校验、版本递增约束
- `tests/test_policy_change.py`：积压期间撤销字段后，候选离开/保留匹配结果、
  重投按当次版本重新筛选与裁剪、单次领取版本一致性
