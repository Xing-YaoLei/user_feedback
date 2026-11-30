# pro189 — 持久化日志（有序批量追加）

`src/journal.ts` 提供 `FileJournal`：一个逐条或分批追加、恢复时可重放的本地
JSONL 日志。`src/types.ts` 是协调器的公共类型词汇；`src/index.ts` 是模块入口。

## 记录格式

| 记录 | 形状 |
| --- | --- |
| 单条事件（历史格式） | `{ "version": 1, "at", "changeId", "type", ... }` |
| 批次开始 | `{ "meta": "batch_begin", "version": 1, "batchId", "count" }` |
| 批次提交 | `{ "meta": "batch_commit", "version": 1, "batchId", "count" }` |

`appendBatch(events, { batchId? })` 把 `batch_begin`、按顺序排列的事件、`batch_commit`
合并成一次写入并一次 `fsync`，返回批次 id。单条记录和批次可以交错出现在同一个
文件中；`readAll()` 始终返回扁平、按文件顺序排列的事件序列。

## 恢复语义

- 只有存在匹配 `batch_commit` 的批次才会进入 `readAll()` 的结果。半写批次
  即使前面的每条事件记录都能单独解析，也整体丢弃。
- 文件末尾的残缺记录（撕裂的尾行、未提交批次）在读取时忽略，并在下一次追加
  前截断到最后一个完整边界，因此进程重启后可以从该边界继续追加。
- 文件**中段**的损坏（后面还有记录）仍然抛出 `corrupt journal ... line N`。
- 批次记录中的 `batchId`/`count` 不一致、或一个批次里事件数量与声明不符，
  视为损坏并报告。
- 含 `meta` 字段的对象不能作为普通事件写入，以免在恢复时被误认为批次标记。

## 使用

```ts
import { FileJournal } from './src/index.ts';

const journal = new FileJournal('journal.jsonl');

journal.append({ version: 1, at: new Date().toISOString(), changeId: 'c1', type: 'change_started' });

// 两个补偿步骤作为一次持久化决定写入
journal.appendBatch([
  { version: 1, at: new Date().toISOString(), changeId: 'c1', type: 'compensation_dispatched', stepId: 'reserve' },
  { version: 1, at: new Date().toISOString(), changeId: 'c1', type: 'compensation_dispatched', stepId: 'ship' },
]);

journal.readAll(); // 扁平事件序列，只含完整批次
```

可运行示例：`node example/batch-journal.ts`。

## 测试

```sh
npm test
```

使用 Node 内置测试框架与内置 TypeScript 支持，无需安装依赖或编译器。
`test/journal.test.ts` 覆盖：旧单条格式、交错批次、半写批次恢复、文件中段
损坏、以及（逐字节截断矩阵）任意崩溃点下都不暴露半写批次并能继续追加。
所有临时日志都创建在 `test/` 下的临时目录中，测试结束后清理。
