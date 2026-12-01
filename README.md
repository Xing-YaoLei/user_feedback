# configcenter — 配置中心：绑定实际受影响对象的预览与发布

一个纯标准库的 Python 3.14 配置中心。核心约束：

> 审核员确认的是**哪些实例的有效值会从什么变到什么**，而不是"哪个层的哪个键被写了"。
> 发布时用**当时的实例目录**重新计算一遍差异；只要实际差异与审核时的绑定一致就允许发布，
> 期间对无关层的改动不受影响也不被覆盖。

## 快速开始

```bash
python3 -B -m configcenter          # 可复现的端到端演示
python3 -B -m unittest discover -s tests -v   # 全部本地断言
```

```python
from configcenter import ConfigCenter, ManualClock

center = ConfigCenter.build(
    global_config={"http.timeout_ms": 1000, "http.retries": 2},
    groups={"prod": {"http.timeout_ms": 1500}},
    instances={"prod-a": "prod", "prod-b": "prod", "prod-c": "prod", "lab-1": None},
    clock=ManualClock("2026-05-01T00:00:00Z"),
    secret=b"deploy-pipeline-key",
)
center.set_value("http.timeout_ms", 2000, scope="instance", instance="prod-c")

draft = center.draft(description="raise prod timeout")
draft.set("http.timeout_ms", 2500, scope="group", group="prod")

preview = center.preview(draft)      # 只读：哪些实例会从什么变到什么
preview.affected_instances           # ['prod-a', 'prod-b']  (prod-c 被实例层钉住)
preview.describe()
# ['prod-a.http.timeout_ms: 1500 -> 2500',
#  'prod-b.http.timeout_ms: 1500 -> 2500']

credential = center.approve(preview, reviewer="alice")   # 绑定实例+前后值的一次性凭据
result = center.publish(credential)                      # 用当时目录重算，再决定
result.status                                            # 'published'
center.effective("prod-a", "http.timeout_ms")            # 2500
```

## 优先级

有效值按从具体到通用的严格优先级解析，**最具体者胜**：

| 顺序 | 层 | 说明 |
|---|---|---|
| 1 | `instance` | 只对某个实例生效，覆盖一切 |
| 2 | `group` | 对该分组内全部实例生效 |
| 3 | `global` | 所有实例的默认值 |

位于 `configcenter/catalog.py` 的 `PRECEDENCE` 是唯一事实来源。某层未定义某个键时
不参与解析，绝不会用"空值"遮挡下层。实例 id 与分组名唯一，因此不会出现同优先级的平局。

## 预览差异（`Preview`）

`preview(draft)` 在**当前目录快照**上试算草稿，不写入任何状态，返回：

* `deltas`：每个 `(实例, 键)` 的 `before_present/before/after_present/after`，
  以及生效来源层（`before_source` / `after_source`）与所属分组。新增实例的 `before`
  为未设置，并标记 `instance_added=True`。
* `layer_changes`：对象级别的层写入（哪层的哪个键怎么变）。它解释差异从何而来，
  但**不是**审核凭据的绑定对象。
* 完全被更高优先级遮住的写入不会产生实例差异（也就不需要审核）；
  写入共享层则按它实际触达的实例逐条列出。

## 凭据（`Credential`）

`approve(preview, reviewer=...)` 会：

1. 要求预览至少影响一个在线实例；
2. 把**草稿的绝对变更**与**每个实例的键 + 前后值**一起放入载荷；
3. 用配置中心的 HMAC 密钥签名，生成可交给部署流水线的 `token`。

因此凭据是"批准了这份具体差异"的声明，而不是通用发布权限：篡改 token、用别的中心签发的
token、或拿它去做别的变更都会在验签/摘要校验处失败。凭据是一次性的。

## 发布（`publish`）

发布时**不信任审核时的快照**，而是在当时的实例目录上重新应用同一份草稿并重算差异，
再与凭据绑定的差异比较。比较只使用"实际差异"：实例、键、存在性与前后值。
分组归属与生效层只用于展示，因此并发地把实例换组、或让某键改由另一层提供，
只要实例读到的值不变，就不影响发布。

| 发布时的情况 | 结果 |
|---|---|
| 实际差异与绑定完全一致 | `published`：原子提交，凭据作废 |
| 有人改了**无关**层/键/实例，实际差异不变 | `published`，并发改动原样保留 |
| 新增实例**也会被改到**（差异集合变大） | `rejected`，返回新预览 |
| 原值已被别人改掉（`before` 不一致） | `rejected`，返回新预览 |
| 已审核实例不再受影响 / 被移出目标分组 | `rejected`，返回新预览 |
| 草稿里的实例新增/移动与并发操作冲突 | `rejected`（`review.conflict=True`） |

拒绝路径的保证：

* **不写入任何层**（多变更草稿也一样，不会部分生效）；
* 凭据被标记为 `rejected`，不能重试；
* `result.approved` 是审核时的绑定，`result.recomputed` 是发布时重算的真实对象变化，
  `result.review` 分类给出新增/消失/原值变/目标值变，`result.new_preview` 是可直接再审的
  新预览（目录冲突时会退化为可重算的 rebase 视图）；
* 审计日志 `center.publish_attempts()` 留下完整的对象级变化；
* **在线实例继续读到提交前的有效配置**——读取端 `center.live(instance_id)` 或
  `center.effective(...)` 始终从当前已提交快照解析，被拒绝的尝试不会触碰该快照。

## 其它入口

* `center.set_value / delete_value / register_instance / move_instance / unregister_instance`
  ：直接写入（用于初始化或模拟并发操作者）。
* `Draft.set(key, DELETE, ...)` 与 `Draft.delete(...)` 等价，用于删除覆盖、露出下层值。
* `center.approve(preview, require_current=True)`：审核前先校验预览仍与目录一致。
* 预览在生成时冻结草稿快照；之后再往同一个 `Draft` 里追加变更，不会改写既有预览或凭据。
* `ConfigCenter.to_state()` / `from_state()` 与 `JsonStateStore`：把目录与层状态序列化为
  JSON。凭据自带签名草稿，因此**换进程/换机器**也能凭 token 发布；已消费/已拒绝的凭据
  状态同样随状态持久化，不能重放。
* `ManualClock`：可推进、可设定的时钟，测试与演示均使用它。

## 目录结构

```
configcenter/
  catalog.py      层、目录、快照与优先级解析（PRECEDENCE）
  values.py       JSON 值校验、规范化、规范文本比较、DELETE 哨兵
  draft.py        绝对变更草稿（set/delete/add_instance/move_instance）
  diff.py         实例级差异计算、层差异、发布时重算与比较
  credentials.py  签名载荷、一次性凭据
  preview.py      预览对象
  center.py       ConfigCenter / LiveConfig / PublishResult（对外入口）
  storage.py      JSON 状态适配器
  clock.py        ManualClock
  errors.py       异常层次
  demo.py         可复现演示
tests/
  test_precedence.py      全局/分组/实例优先级
  test_preview.py         预览差异、遮蔽、新增实例
  test_publish.py         正常发布、无关变更、各类拒绝、凭据完整性
  test_publish_nuances.py 多键草稿、被遮蔽的新实例、删除、实例变更
  test_adapters.py        时钟、持久化、跨进程凭据、演示
```

所有临时文件都由 `tempfile.TemporaryDirectory` 在工作区内创建并在测试结束时清理。
