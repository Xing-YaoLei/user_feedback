# MQTT 5 非共享订阅路由内核

纯 TypeScript 实现的 MQTT 5 非共享订阅路由内核（Node.js，无第三方依赖）。输入是已经解析好的事件（发布 / 单过滤器订阅替换 / 退订 / 推进时间），输出是每个客户端的投递结果，并附带由哪些过滤器贡献的解释。

## 运行环境

- Node.js ≥ 22.6（利用内置 TypeScript 类型擦除直接运行 `.ts`，无需编译器；开发环境为 Node 26）
- 无 npm 依赖

## 验证

```bash
npm test
```

使用 Node 内置测试框架运行 `test/*.test.ts`，包含真实断言、交错事件流场景、崩溃恢复（快照/恢复）场景及随机交错确定性校验；任何断言失败都会以非零码退出。

## 模块入口

- `src/router.ts` — `MqttRouter` 类（主入口，`process(event)` / `processAll(events)` / `snapshot()` / `MqttRouter.restore()`）
- `src/match.ts` — 主题过滤器匹配（`+` / 尾部 `#` / `$` 边界）与合法性校验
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

## 语义要点

- **保留消息**：每个主题仅存最后一份；保留发布的空载荷删除旧值，但仍正常参与本次实时路由；带 Message Expiry 的保留消息过期后不再补发（时间仅由 `advanceTime` 推进）。
- **Retain Handling**：`0` 总是补发；`1` 仅对该客户端的新过滤器补发（替换同一过滤器不算新订阅，不会重复触发历史消息）；`2` 不补发。补发快照只使用该过滤器的 QoS 与订阅标识，`RETAIN=1`，QoS 取保留值与订阅值的较小者。
- **实时投递**：先收集客户端全部命中过滤器，按各自 Retain As Published 算出的最终 RETAIN 位分组，每组一份消息；QoS 取发布值与组内最大订阅值的较小值；订阅标识按各匹配项的出现次数保留（重复不去重）；`matchedFilters` 说明贡献来源。
- **原子性**：一次事件处理整体完成保留值更新与路由计算。
- **崩溃恢复**：`snapshot()` 输出 JSON 可序列化状态，`MqttRouter.restore()` 重建后继续处理与未中断运行结果一致。
