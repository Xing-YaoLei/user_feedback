# partitioned-message-batcher

按分区工作的消息封装/凑批模块（TypeScript，Node.js 原生运行，无需编译器）。

## 模块入口

- `src/index.ts` — 导出入口
- `src/batcher.ts` — `PartitionedMessageBatcher` 实现

```ts
import { PartitionedMessageBatcher } from './src/index.ts';

const batcher = new PartitionedMessageBatcher({
  maxRecordsPerBatch: 100,  // 批内记录数上限（候选前缀上界）
  maxFrameBytes: 1_000_000, // 最终帧字节上限
  maxBatchWaitMs: 20,       // 最长凑批等待时间
  // 异步压缩封装适配器：记录载荷 -> 最终帧字节
  async frameBatch(payloads) { /* ... */ return frame; },
  // 发送适配器：回调可能重复触发，只有首次生效
  sendFrame(frame, done) { /* ... */ done(/* err? */); },
});

const handle = batcher.enqueue('partition-a', payload);
handle.cancel();        // 批次交给发送适配器前可取消
const r = await handle.result; // sent{batchId} | cancelled | too-large | failed{error}
```

## 语义要点

- 每轮固定该分区待发消息的有界前缀作为候选；按适配器**实际生成的字节**选出能容纳的最长前缀（压缩长度不随记录数单调，不会在第一次超限时截断）。
- 所有包含队首的候选都放不下时，仅队首以 `too-large` 失败，继续处理后续记录。
- 消息在批次交给发送适配器前可取消；被取消的消息不出现在帧中；异步压缩期间发生取消时，陈旧候选结果被丢弃并重新计算。
- 传输接纳后消息返回 `sent`，不承诺撤回；发送结果可按消息逐条追溯（每个 handle 独立 resolve，携带 `batchId`）。
- 相同分区前一批发送终结后才发送下一批；不同分区并行；重复回调只结算一次。
- 凑批等待到期会封口尚未封口的候选；候选达到记录数上限时立即封口。

## 运行测试

```sh
npm test
```

使用 Node 内置测试框架与内置 TypeScript 类型擦除支持（Node ≥ 23），断言失败时以非零码退出。测试全部使用本地合成数据与调用方适配器，覆盖：非单调压缩选前缀、队首过大、取消（封口前/压缩中/移交后）、重复回调、发送适配器同步崩溃、压缩适配器拒绝、同分区串行、跨分区并行、凑批窗口封口。
