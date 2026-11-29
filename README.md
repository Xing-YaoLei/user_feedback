# shared-dedup-window

多 Worker 共享内存去重窗：多个 Node.js Worker 通过同一块 `SharedArrayBuffer`
登记 32 位序号，每条消息得到唯一的首次接纳决定。纯 TypeScript（Node 内置类型擦除直接运行），
零依赖，并发控制全部基于 `Atomics` 无锁协议。

## 语义

每个会话（session）从扩展序号 0 开始。`register(sessionId, seq32)` 返回：

| 决定 | 含义 |
| --- | --- |
| `accept` | 首次接纳；保留窗内同一扩展序号至多一次 |
| `duplicate` | 窗内该扩展序号已被接纳过 |
| `too-old` | 候选落在保留窗 `(highRel - W, highRel]` 之外（或会话起点之前），窗外旧值不再放行 |
| `session-invalid` | 迟到旧会话调用，无权操作新会话 |
| `ambiguous` | 相对当前最高进度恰好半个序号圈（2^31），不猜方向、不改变状态 |
| `need-new-session` | 候选将达到非负有符号 64 位界限（2^63-1），要求换会话 |

- 窗口宽度 `W < 2^31`（小于半个序号空间）；按相对最高进度的模 2^32 差判断前后，
  合法向前进度小于半圈；扩展序号持续跨越 32 位回绕。
- 会话换代（`startNewSession()`）清空逻辑去重事实；换代与巨大前跳都是 O(1)，
  槽位靠"会话标记 + 序号出窗"惰性失效，不逐槽清理。
- 存储量严格由窗口宽度约束：`64 + W * 16` 字节。
- 所有并发决定可线性化：accept 的线性化点是槽位认领成功且会话核对通过的时刻；
  暂停在更新中途的 Worker 恢复后会重新读取当前状态继续协议。

## 使用

```ts
import { SharedDedup, Decision } from './src/dedup.ts';

// 主线程：创建（窗口宽度 W）
const dd = SharedDedup.create(1024);
const sab = dd.sab; // 传给 Worker

// Worker 内：附加
const worker_dd = SharedDedup.attach(sab);

const sid = dd.sessionId;               // 当前会话 id
const r = dd.register(sid, 42);         // 登记 32 位序号
// r = { decision: 'accept', sessionId: 1, extSeq: 42n }

const newSid = dd.startNewSession();    // 会话换代，返回新会话 id
```

调用方适配器（自动跟踪会话、需要时换代）见 `src/adapter.ts`：

```ts
import { DedupClient } from './src/adapter.ts';
const client = new DedupClient(dd);
const r = client.submit(seq32);
```

## 测试

```sh
npm test
```

使用 Node 内置测试框架与内置 TypeScript 支持（Node >= 23.6，开发环境 v26），无需安装任何依赖。
断言失败时以非零码退出。测试全部使用本地合成数据，不访问外部服务：

- `test/semantics.test.ts` — 单线程语义：顺序接纳/重复、窗口滑动边界、向前跳、
  恰好半圈（状态不变）、32 位回绕与多次连续回绕、64 位界限前要求换会话、
  会话换代清空去重事实、存储上界、调用方适配器。
- `test/interleaving.test.ts` — 真实 Worker + 协议中间点确定性暂停：
  高水位推进后暂停/恢复重判、回收槽位中途遇会话换代、认领后核对前换代、
  Worker 在更新中途被 `terminate()`（崩溃）后共享窗一致性、双 Worker 同序号竞争。
- `test/stress.test.ts` — 多 Worker 自由竞争回绕前后的序号并反复复用槽位，
  按 (会话, 扩展序号) 核对唯一接纳记录；会话换代与并发登记交织下的不变量。

## 结构

```
src/dedup.ts              核心模块（共享内存布局 + 无锁协议）
src/adapter.ts            调用方适配器
test/helpers/dedup-worker.ts  测试 Worker（可武装暂停点）
test/helpers/driver.ts        主线程 Worker 驱动
test/*.test.ts            测试
```

## 已知限制

- 全局序号空间（2^63）在所有会话间共享：换会话不会回收已消耗的全局序号
  （这是高水位单调性的代价，保证旧会话迟到的 CAS 无法污染新会话）。
- Worker 若在持有槽位 BUSY 的数条指令窗口内被强行 `terminate()`，该槽类会自旋等待
  （SharedArrayBuffer 没有 128 位 CAS，无法彻底避免）；测试中的"更新中途崩溃"
  打在安全点（高水位已推进、槽位未认领）上。
- 会话 id 为单调递增的 31 位正整数，生命周期内会话数不应超过 2^31-1。
