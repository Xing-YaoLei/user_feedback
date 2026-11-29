# paginated-rpc-iterator

Node.js 上的分页 RPC 迭代器（TypeScript，无构建步骤，Node ≥ 24 直接运行）。

## 运行

```sh
npm test    # node --test：真实断言，含交错/崩溃/恢复场景，失败时非零退出
npm start   # 运行 examples/demo.ts 演示
```

## 模块入口

- `src/index.ts` — `createPaginatedIterator(adapter, options)`
- `src/adapter.ts` — 调用方适配器接口 `PageAdapter` / `PageStream`，以及本地合成适配器 `SyntheticAdapter`（内存数据 + 故障注入，测试/演示用，不依赖真实外部服务）
- `src/iterator.ts` — `PaginatedIterator` 本体
- `src/errors.ts` — `SnapshotExpiredError` / `SnapshotInconsistencyError` / `RetryExhaustedError` / `ProtocolError`

## 适配器协议

适配器按游标打开一页流：先返回响应头（快照身份 + 下一游标——此时本页尚未读完，
客户端即可用下一游标预取后页），再逐条返回字节记录，最后返回正常结束标记。
同一快照内同一游标必须重播相同记录。

## 迭代器行为

- 输出按页和页内位置标记（`pageIndex` / `offsetInPage`）；后页可预读但绝不越过前页。
- 失败页在 `retryBudget` 内从页首重读：跳过已递交前缀前核对其**条数**与
  **带长度定界的 SHA-256 摘要**；前缀或下一游标改变即抛 `SnapshotInconsistencyError`，
  不继续拼接。已交给应用的记录不会再次出现。
- 快照过期抛 `SnapshotExpiredError`，明确终止，不自动换新快照。
- 调用方设置：单记录最大字节数、预取页数、实际在途调用数、总缓存预算。
  后页不能占尽前页继续读取所需的空间（为前页保留 `maxRecordBytes`）；
  空页也推进游标；游标环（`state().completedRing`）返回已完成页的定位信息。
- `close()` 取消全部未完成流，实际退出前保留相应占用
  （`state().cleanup`: `active` → `closing` → `closed`）。
- `state()` / `position()` 可随时查询当前页、已递交位置与清理状态；
  应用只观察到原快照的一段有序前缀。

## 测试覆盖

`test/iterator.test.ts`：多页顺序与空页推进、预取不越过前页、前页已输出数条后断流且
后页已到达时的接续（无重复）、前缀/下一游标改变报快照不一致、快照过期明确终止、
快照身份跨页改变、单记录超限、缓存预算保留、在途调用数上限、重试预算耗尽、
取消与占用保留、同游标重播一致性。
