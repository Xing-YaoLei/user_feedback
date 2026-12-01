# service_directory

一个服务别名的目录库：别名既可以引用若干真实服务实例，也可以引用其他别名。
它负责两件事：

1. **解析**：把别名解析成最终成员列表；实例按稳定身份（`identity`）归并，
   同一实例从多条可达路径进入结果时只返回一次。
2. **变更通知**：订阅者按别名观察其**最终成员**的变化；只有真正失去最后一条
   路径的实例才会被报告为移除。

无第三方依赖，Python 3.10+（在 3.14 上验证）。

## 使用

```python
from service_directory import (
    AliasRef, Instance, InstanceRef, ServiceDirectory,
)

directory = ServiceDirectory({
    "orders":   [AliasRef("payments"), InstanceRef("orders-api-1")],
    "payments": [Instance("payments-api-1", region="eu"), AliasRef("ledger")],
    "ledger":   [InstanceRef("ledger-1")],
    "frontend": [AliasRef("orders"), AliasRef("payments")],
})

directory.identities("frontend")
# ('payments-api-1', 'ledger-1', 'orders-api-1')

directory.watch("frontend", lambda event: print(event.added.identities))
events = directory.remove_reference("orders", AliasRef("payments"))
# events["orders"].removed -> ('payments-api-1', 'ledger-1')：orders 不再能到达它们。
# events 里没有 "frontend"：frontend 仍通过自己的 AliasRef("payments") 到达同样成员，
# 最终成员未变，因此不通知，且 resolve("frontend") 仍然返回原来的同一个列表对象。
```

### 引用类型

| 构造 | 含义 |
| --- | --- |
| `InstanceRef("id")` | 指向一个真实服务实例，按 `id` 归并 |
| `Instance("id", **payload)` | 同上，并可附加只读元数据（`payload`） |
| `AliasRef("name")` | 指向另一个别名，可多层嵌套 |
| 裸字符串 | **不接受**（`TypeError`），避免别名/实例歧义 |

引用目标必须存在：配置里出现不存在的别名或未定义的引用会被整体拒绝
（`UnknownReferenceError`）。

### 主要 API

| 方法 | 说明 |
| --- | --- |
| `resolve(alias)` / `identities(alias)` | 返回最终成员（`MemberList` / 身份元组） |
| `references(alias)` | 别名当前的直接引用 |
| `set_aliases(mapping)` | 以一次原子变更替换整张图；返回变更事件 |
| `set_references(alias, refs)` | 替换单个别名的引用 |
| `remove_reference(alias, ref)` | 删除一条引用 |
| `remove_alias(alias, cascade=True)` | 删除别名；默认同时移除指向它的引用 |
| `watch(alias, callback)` | 回调式订阅，返回 token |
| `subscribe(alias)` / `pop_events(token)` | 队列式订阅 |
| `unsubscribe(token)` | 取消订阅 |

## 不变式与行为约定

**解析与归并**

- 成员按身份归并，与对象实例或路径数量无关；同一身份只出现一次。
- 顺序由引用的深度优先首次到达顺序决定，因此对同一张图可重复。
- 别名链很长时也不会触发递归上限（解析与环检测均为迭代实现）。

**配置更新是原子的**

- 更新若引入别名引用环，抛出 `CycleError`，其 `.chain` 给出闭合的引用链，
  例如 `("orders", "payments", "settlement", "orders")`，消息为
  `orders -> payments -> settlement -> orders`。
- 更新若引用不存在的别名，抛出 `UnknownReferenceError`。
- 上述任一情况下，**当前查询继续使用更新前的图**，且不会派发任何通知。

**通知只看最终成员**

- 一次更新后，只有最终成员集合真正变化的别名才产生事件，事件里的
  `added` / `removed` 是与上一个已提交状态的差集。
- 删除一条引用后，即使上层有多个别名受影响，**只有失去最后一条路径的实例
  才会出现在 `removed` 中**；仍可从其他路径到达的实例不产生移除。
- 若一批变更只是更换路径而最终成员不变，订阅者不会收到事件；并且只要成员
  集合不变，`resolve()` 继续返回**同一个 `MemberList` 对象**（顺序也保持），
  调用方可以继续沿用手里已有的列表。
- 回调在新配置提交之后才执行，因此回调内查询目录看到的是新图；回调抛出的
  异常被记录在 `directory.callback_errors` 中，不会回滚更新或影响其他订阅者。

## 运行测试

```bash
python3 -B -m unittest discover -s tests -v
```

测试全部使用内存数据与显式构造的图，不依赖网络、真实时钟或随机性，可重复执行。

## 命令行示例

```bash
python3 -m service_directory config.json
```

`config.json` 形如：

```json
{
  "orders":   [{"alias": "payments"}, {"instance": "orders-api-1"}],
  "payments": [{"instance": "payments-api-1"}, {"alias": "ledger"}],
  "ledger":   [{"instance": "ledger-1"}]
}
```
