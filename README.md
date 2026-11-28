# config-push-state-machine

按资源名和不可变版本返回差量的配置推送状态机（Node.js + TypeScript，无第三方依赖）。

## 模型

- **原子响应**：一次响应携带一批资源事实（`resources`）与显式删除项（`removed`）。ACK 表示本响应全部应用，NACK 表示全部未应用。
- **每资源类型最多一份在途响应**，以 `(streamId, type, nonce)` 三元组定位；旧流或未知 nonce 的 ACK/NACK 一律忽略。
- **双状态**：最新期望状态（desired）与客户端已确认状态（acked）分开保存；等待 ACK 期间 desired 可继续变化，确认后重新计算差量。
- **ACK** 只应用该响应携带的事实，随后重算差量；**NACK** 不改变 acked，且目标未变化时不立即循环重发。
- **订阅即新兴趣代次**：即使客户端曾报告相同版本，也必须回当前内容或不存在结果；退订后不再推，再订阅创建新代次，旧确认不满足新代次的强制回包。
- **重连**用客户端给出的初始版本表重建 acked 基线，不沿用旧流未确认推断；资源删除产生显式删除通知；同名同版本不同内容抛 `SourceConflictError`。

## 模块入口

```ts
import { ConfigDistributor } from './src/index.ts';

const d = new ConfigDistributor();
// 来源侧
d.upsertResource('type-a', 'res1', 'v1', 'content'); // 新版本触发差量
d.deleteResource('type-a', 'res1');                  // 显式删除通知
// 客户端侧
const streamId = d.connect('c1', { 'type-a': { res1: 'v0' } }); // 初始版本表重建基线
d.subscribe('c1', 'type-a', ['res1']);
const responses = d.takeResponses('c1');             // 取走待发送响应
d.ack('c1', streamId, 'type-a', responses[0].nonce); // 或 d.nack(...)
d.unsubscribe('c1', 'type-a', ['res1']);
```

观测接口：`confirmedState(clientId, type)`、`subscriptionsOf(clientId, type)`、`inflightNonce(clientId, type)`、`desiredVersion(type, name)`。

## 测试

```sh
npm test
```

使用 Node 内置测试框架直接运行 TypeScript（可擦除类型语法，无需编译器）。测试覆盖：新订阅强制回包、等待 ACK 期间更新、NACK 不循环重发、删除后重建、退订/再订阅代次、重连基线重建、旧流迟到 NACK、来源冲突、nonce 定位及全链路交错场景。
