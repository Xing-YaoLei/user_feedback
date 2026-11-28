# rendezvous-kernel

Node.js 上的零缓冲消息通道内核（TypeScript，无第三方依赖）。发送与接收只有在成对匹配时才结束；多分支等待统一为一个 `select` 操作，每个操作最终只选中一个分支，成交时配对双方获得同一份决定。

## 运行环境

- Node.js ≥ 22.6（利用内置 TypeScript 类型擦除直接运行 `.ts`，无需编译器；开发验证使用 Node v26）
- 无 npm 依赖，无需 `npm install`

## 常用命令

```bash
npm test    # 运行全部断言（node:test），失败时非零退出
npm run demo # 基于真实时钟的最小示例
```

## 模块入口

- `src/index.ts` — 公共导出入口
- `src/kernel.ts` — `Kernel` / `Channel` / `select` 内核
- `src/scheduler.ts` — 可注入时间源：`RealScheduler`（墙钟）与 `ManualScheduler`（测试用确定性时钟）
- `test/kernel.test.ts` — 全部行为断言

## 使用示例

```ts
import { Kernel, ManualScheduler } from './src/index.ts';

const kernel = new Kernel({ onDiagnostic: (d) => console.error(d) });
const chA = kernel.channel<string>();
const chB = kernel.channel<string>();

// 单通道发送/接收（等价于单分支 select）
const send = chA.send('hello');        // 直到有接收者配对才完成
const recv = chA.recv();
console.log(await recv.promise);       // { status: 'committed', branchIndex: 0, value: 'hello' }

// 多分支 select：只选中一个分支，其余分支在成交时被原子撤下
const handle = kernel.select(
  [
    { kind: 'send', channel: chA, payload: 'x' },
    { kind: 'recv', channel: chB },
  ],
  { deadline: 1000 },                  // 相对内核调度器的绝对时间
);
handle.onSettled((outcome) => { /* 同步通知，可在其中登记新操作 */ });
handle.cancel();                       // 撤下整个未成交操作
```

## 语义要点

- **统一操作模型**：`send` / `recv` 是单分支 `select`；每个操作在登记时获得递增序号。
- **载荷快照**：发送载荷在登记时通过 `structuredClone` 快照，之后的修改不影响接收方。
- **确定性配对**：可行配对按（双方序号较小值、较大值、较早操作的分支下标、较晚操作的分支下标）字典序排序，每轮提交最前一对，直到无可行配对。同一 select 的分支之间绝不自配对。
- **原子成交**：先确定双方胜出分支并撤下双方其余分支，再按登记序号顺序通知双方；双方拿到的是同一次成交的决定。
- **取消 / 期限**：`handle.cancel()` 或 `deadline` 到达会撤下整个未成交操作（全部分支），已成交操作不受影响。
- **关闭通道**：只使该通道上的分支失败；操作还有其他存活分支时继续可匹配，全部分支失效时 select 才以 `all-branches-closed` 结束。已关闭通道上的新操作立即失败。
- **通知**：`onSettled` 监听器同步触发，可在其中同步登记新操作（同一轮匹配循环会继续处理）；监听器抛出的异常只记入 `onDiagnostic`，不回滚已成交载荷，也不阻止另一方获知结果。
- **时间注入**：`Kernel` 构造函数接受 `scheduler`，测试用 `ManualScheduler.advanceTo(t)` 驱动期限。

## 测试覆盖（`npm test`）

零缓冲会合、载荷快照、配对排序（序号与分支下标决胜）、两个交叉 select 与独立接收者竞争的实际配对、禁止自配对、取消/期限整体撤下且无幽灵发送、关闭通道的部分/全部失效、通知内同步登记新操作、通知异常仅记诊断（崩溃场景）、单操作恰好一次结果。
