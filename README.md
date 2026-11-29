# CFSM 协议兼容验证模块

在 Node.js 上用 TypeScript 实现的通信有限状态机（Communicating FSM）协议兼容
验证器：给定两端有限状态机、初态、终态与两个方向的 FIFO 通道容量，穷尽探索
全部可达组合状态，报告 **死锁** 与 **尾报文错误** 两类协议不兼容；支持预算化、
可断点续跑的广度优先搜索。

运行环境：Node.js ≥ 22.6（开发验证于 Node v26.8.1），直接运行可擦除类型语法的
TypeScript，无需安装编译器或任何外部依赖。

## 快速开始

```bash
npm test     # 运行全部真实断言测试（含交错/死锁/尾报文/预算恢复场景），失败时非零退出
npm run demo # 运行“先发 x 再发 y vs 先等 y 再等 x”的 FIFO 死锁演示
```

## 模型输入

```ts
import { verifyProtocol, type ProtocolModel } from './src/index.ts';

const model: ProtocolModel = {
  name: 'xy-order-mismatch',
  capacity: { AtoB: 2, BtoA: 2 },          // 两方向通道容量（正整数，条数）
  A: {
    id: 'A',
    states: ['a0', 'a1', 'a2'],
    initial: 'a0',
    finals: ['a2'],                         // 终态不得有后续转移（校验强制）
    transitions: [
      { id: 'Ax', from: 'a0', to: 'a1', kind: 'send', message: 'x' },
      { id: 'Ay', from: 'a1', to: 'a2', kind: 'send', message: 'y' },
    ],
  },
  B: {
    id: 'B',
    states: ['b0', 'b1', 'b2'],
    initial: 'b0',
    finals: ['b2'],
    transitions: [
      { id: 'BwaitY', from: 'b0', to: 'b1', kind: 'recv', message: 'y' },
      { id: 'BwaitX', from: 'b1', to: 'b2', kind: 'recv', message: 'x' },
    ],
  },
};

const result = verifyProtocol(model);
// result.status: 'clean' | 'deadlock' | 'trailing_message' | 'undecided'
// result.trace:  失败时的最短转移 ID 轨迹；result.badState: 实际坏组合状态
```

转移三种 `kind`：

| kind    | 语义 | 通道影响 |
|---------|------|----------|
| `send`  | 向本机器对端通道发送有限类型 `message` | 对应方向通道 **未满** 才可执行，入队尾 |
| `recv`  | 等待输入通道 **队首** 恰好是 `message` | 只看队首，匹配才消费；不能跳过/挑选 |
| `local` | 本地动作，允许非确定选择 | 不消耗任何通道 |

转移 `id` 必须全局唯一；最短轨迹同长时按 ID 序列字典序决胜。

## 判定规则

对每个可达组合状态（两台机器当前状态 + 两条有序报文队列）：

1. **正常结束**：双方均在终态且两通道为空；
2. **尾报文错误 `trailing_message`**：双方均在终态，但通道中仍有报文；
3. **死锁 `deadlock`**：双方均无可执行转移，却未正常结束（含一方终结、
   另一方卡死，或双方互相等待队首不匹配的报文）；
4. 其余状态继续展开全部非确定选择；所有可达组合状态穷尽且未发现 2/3，
   才给出 `clean`（本模型下未发现这两类错误的证明）。

题目原型（容量 2）下，A 发出 `x,y` 后通道队首是 `x`，而 B 先等 `y`：
验证器判 `deadlock`，轨迹 `['Ax','Ay']`，坏状态队列严格保持 `['x','y']`，
不会把 FIFO 报文重排成虚假成功。容量 1 时 `Ay` 因通道满被阻塞，
最短轨迹缩短为 `['Ax']`。

## 轨迹重放

失败轨迹可逐步重放，逐步核对前后组合状态，确认确实到达报告的坏状态：

```ts
import { replayTrace, assertTraceReaches } from './src/index.ts';

for (const step of replayTrace(model, result.trace)) {
  console.log(step.index, step.machine, step.transitionId, step.before, step.after);
}
assertTraceReaches(model, result.trace, result.badState); // 不一致会抛 ReplayError
```

## 预算与断点续跑

预算按“扩展的组合状态数”计量。耗尽时返回 `undecided` 与可继续前沿，
**不会**提前声称无错误：

```ts
let r = verifyProtocol(model, { budget: 100 });
while (r.status === 'undecided') {
  r = verifyProtocol(model, { budget: 100, resumeFrom: r.checkpoint });
}
```

检查点（`Checkpoint`）携带：

- `modelIdentity`：规范化模型输入的 SHA-256 指纹。续跑时机器或容量有任何
  改动都会指纹不匹配，抛 `ResumeError` 拒绝继续；
- `visited`：已访问组合状态键；
- `frontier`：可继续的 BFS 前沿（状态 + 轨迹）；
- `stats`：累计统计与已用预算。

需要跨进程持久化时使用 `saveCheckpoint(path, checkpoint)` /
`loadCheckpoint(path)`（JSON 编解码，坏文件抛 `CheckpointFormatError`）。

## 正确性要点

- **最短 + 决胜**：BFS 保证首个错误轨迹最短；每层对双方可执行转移按
  转移 ID 全局字典序（跨机器统一比较）展开，同层首个失败轨迹即同长下
  ID 序列字典序最小者。
- **状态归并保序**：归并键为
  `[stateA, stateB, AtoB有序数组, BtoA有序数组]` 的规范化 JSON，
  `[x,y]` 与 `[y,x]` 是不同状态，绝不只记各类型数量；循环协议因此既可
  正常终止搜索，又不会丢失顺序信息。
- **终态无出路**：建模阶段强制终态不存在任何后续转移，违反即抛
  `ModelValidationError`。

## 目录结构

```
src/
  types.ts       公共类型
  model.ts       模型校验、规范化、身份指纹、邻接表编译
  state.ts       组合状态、FIFO 通道操作、可执行转移枚举
  search.ts      预算化 BFS、死锁/尾报文判定、轨迹重放
  checkpoint.ts  检查点 JSON 编解码与文件读写
  index.ts       统一入口
test/
  protocol.test.ts  node:test 测试套件（23 个用例，npm test 入口）
examples/
  demo.ts           题目原型演示
```
