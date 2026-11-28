# 请求优先级目录及可运行队列

Node.js + TypeScript（使用 Node 内置类型擦除，无需安装编译器）实现的请求优先级目录与按服务池派发的可运行队列。

## 运行

```bash
npm test    # 运行全部断言测试（含题目要求的共享子请求/交错/崩溃场景）
npm start   # 运行共享子请求场景的演示脚本
```

要求 Node.js ≥ 22.18（直接运行可擦除类型语法的 `.ts`）。所有测试使用本地合成数据，不依赖外部服务，不产生工作区外的临时文件。

## 模块入口

- `src/index.ts` — 统一出口，导出 `PriorityDirectory` 与 `RunnableQueue` 及相关类型。
- `src/priority-directory.ts` — 优先级目录：无环依赖图 + 有效优先级继承与传播。
- `src/runnable-queue.ts` — 可运行队列：生命周期状态机 + 按池派发。

## 核心语义

### 优先级目录（PriorityDirectory）

- 每个请求有：服务池 `pool`、基础整数优先级 `base`、登记序号 `seq`（递增）、等待依赖集。
- **有效优先级** = `max(自身基础值, 所有活跃传递等待者的有效优先级)`。
- **无环**：`addDependency(id, dep)` 若使 `dep` 沿等待边可达 `id`，返回 `{ ok: false, cycle: [...] }` 并保持原图不变；自依赖同样被拒绝。
- **双向传播**：`setBasePriority`（升/降）、`removeDependency`、`detach`（完成/取消/失败时摘除等待边）都沿真实依赖边做局部重算——只有有效优先级真正变化的节点才把变化推向它的依赖，完全无关的分支不会被访问。
- **可观测**：每次变更返回 `affected: [{ id, previous, current, inheritedVia }]`，其中 `inheritedVia` 是该节点当前有效优先级的一条有效继承路径（从提供最大值的基础优先级源头到本节点）；`inheritancePath(id)` 可随时查询。

### 可运行队列（RunnableQueue）

状态机：`blocked → ready → running → completed`，另有 `cancelled`、`failed` 两个终态。

- `register(id, pool, base, deps)`：已完成的依赖视为已满足；仍有未完成依赖的请求进入 `blocked`，**不进入可运行队列**。
- `markReady(id)`：就绪登记入口（依赖完成时自动触发，显式调用幂等；依赖未完成则拒绝）。
- `dispatch(pool)`：领取该池有效优先级最高的就绪项，**同分按登记序号**；领取后转为 `running` 并移出队列，**不会被重复派出**；无就绪项返回 `null`。
- `complete(id)`：登记完成，解锁依赖全部完成的等待者进入就绪队列。
- `cancel(id)`：取消非终态请求；就绪项移出队列，等待边被摘除，下降沿真实依赖传播——共享子请求只降到其余等待者要求的水平，而不是自己的基础值。
- `fail(id)`：崩溃登记入口（`running → failed`）；失败请求不会被重复派出，等待它的请求保持阻塞。

## 测试覆盖（tests/）

- `priority-directory.test.ts`：链式继承与继承路径、加边成环返回环并保持原图、自依赖、升/降基础值传播、删依赖下降、共享子请求摘除高优先级等待者、无关分支不重算、菱形依赖收敛。
- `runnable-queue.test.ts`：阻塞项不入队、完成自动解锁、派发顺序与同分登记序号、领取后不重复派出、交错优先级变更、取消就绪/运行中请求、崩溃（fail）场景、其他池就绪顺序不受影响、`markReady` 入口、动态增删依赖、终态拒绝变更。
- `shared-subrequest.test.ts`：题目场景——两个不同优先级父请求共享一个子请求，撤销高优先级父请求后子请求降到剩余依赖要求的水平（而非自己的基础值），其他池就绪顺序保持原样；以及撤销与派发交错进行的场景。
