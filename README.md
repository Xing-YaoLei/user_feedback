# MQTT 5 订阅路由内核（共享订阅 + 保留消息）

纯 TypeScript 实现的 MQTT 5 订阅路由内核（Node.js，无第三方依赖）。输入是已经解析好的事件（发布 / 单过滤器订阅替换 / 退订 / 推进时间 / 共享成员状态更新），输出是每个客户端的投递结果，并附带由哪些过滤器贡献的解释。

## 运行环境

- Node.js ≥ 22.6（利用内置 TypeScript 类型擦除直接运行 `.ts`，无需编译器；开发环境为 Node 26）
- 无 npm 依赖

## 验证

```bash
npm test
```

使用 Node 内置测试框架运行 `test/*.test.ts`，包含真实断言、交错事件流场景、崩溃恢复（快照/恢复）场景及随机交错确定性校验（含共享订阅轮转、额度耗尽与多组结算顺序），任何断言失败都会以非零码退出。

## 模块入口

- `src/router.ts` — `MqttRouter` 类（主入口，`process(event)` / `processAll(events)` / `snapshot()` / `MqttRouter.restore()` / `sharedMember(clientId)`）
- `src/match.ts` — 主题过滤器匹配（`+` / 尾部 `#` / `$` 边界）、合法性校验与 `$share/<group>/<filter>` 解析（`parseSharedFilter`）
- `src/types.ts` — 事件与投递结果类型

## 用法

```ts
import { MqttRouter } from './src/router.ts';

const router = new MqttRouter();
const enc = (s: string) => new TextEncoder().encode(s);

router.process({
  type: 'subscribe', clientId: 'c1', filter: 'sensors/+',
  qos: 1, retainHandling: 0, retainAsPublished: false, subscriptionIds: [3],
});

const deliveries = router.process({
  type: 'publish', topic: 'sensors/kitchen', payload: enc('21'),
  qos: 2, retain: true, expiryInterval: 60,
});
// deliveries[0]: { clientId: 'c1', retain: false, qos: 1, matchedFilters: ['sensors/+'], source: 'live', ... }

router.process({ type: 'advanceTime', seconds: 30 });
```

共享订阅：

```ts
// 两个成员加入同一共享组，然后只允许 m1 接收两条、m2 掉线
router.process({ type: 'subscribe', clientId: 'm1', filter: '$share/telemetry/sensors/+',
  qos: 1, retainHandling: 0, retainAsPublished: false, subscriptionIds: [1] });
router.process({ type: 'subscribe', clientId: 'm2', filter: '$share/telemetry/sensors/+',
  qos: 2, retainHandling: 0, retainAsPublished: true, subscriptionIds: [2] });
router.process({ type: 'sharedMemberUpdate', clientId: 'm1', quota: 2 });
router.process({ type: 'sharedMemberUpdate', clientId: 'm2', online: false });

const d = router.process({
  type: 'publish', topic: 'sensors/kitchen', payload: enc('22'), qos: 1, retain: false,
});
// d: [{ clientId: 'm1', sharedGroup: 'telemetry', matchedFilters: ['sensors/+'], qos: 1, retain: false, ... }]
```

## 语义要点

- **保留消息**：每个主题仅存最后一份；保留发布的空载荷删除旧值，但仍正常参与本次实时路由；带 Message Expiry 的保留消息过期后不再补发（时间仅由 `advanceTime` 推进）。
- **Retain Handling**：`0` 总是补发；`1` 仅对该客户端的新过滤器补发（替换同一过滤器不算新订阅，不会重复触发历史消息）；`2` 不补发。补发快照只使用该过滤器的 QoS 与订阅标识，`RETAIN=1`，QoS 取保留值与订阅值的较小者。
- **实时投递**：先收集客户端全部命中过滤器，按各自 Retain As Published 算出的最终 RETAIN 位分组，每组一份消息；QoS 取发布值与组内最大订阅值的较小值；订阅标识按各匹配项的出现次数保留（重复不去重）；`matchedFilters` 说明贡献来源。
- **共享订阅**：过滤器为 `$share/<group>/<filter>`（`group` 不含 `/`、`+`、`#`，`filter` 按普通规则校验）。对每个“组名 + 底层过滤器”组合，按客户端 ID 排序后从**上次选中成员之后**（环形）轮转，跳过离线或额度耗尽的成员，选中一个即扣减该成员一次共享额度（无限额度不扣），并把组合游标移到被选成员。没有可用成员时该组合本次不投递。一次发布命中多个组合时，按组名、再按底层过滤器文本排序逐一结算。共享投递的 QoS 为发布值与所选订阅 QoS 的较小者，RETAIN 由该订阅的 Retain As Published 决定，订阅标识只取该订阅的取值，`sharedGroup` 标识来源组。
- **共享历史与普通订阅**：共享订阅建立时**不补发**历史保留消息（忽略 Retain Handling）；同一客户端的普通订阅照常产生自己的投递（会与共享投递并存）。
- **共享成员状态**：`sharedMemberUpdate` 事件按客户端 ID 维护在线标志与额度（`quota` 为绝对剩余次数，`null` 表示无限，省略表示不变）；`sharedMemberOnline` / `sharedMemberQuota` 是只更新单一字段的等价别名。成员首次加入共享组时默认在线、无限额度；状态与订阅相互独立，退订不会清除。
- **原子性**：一次事件处理整体完成保留值更新与路由计算。
- **崩溃恢复**：`snapshot()` 输出 JSON 可序列化状态（含共享成员状态与各组合游标），`MqttRouter.restore()` 重建后继续处理与未中断运行结果一致。
