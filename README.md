# federated-routing

联邦路径向量路由模块：多 Broker 域邻居转发、增量重选、版本/代次防迟到消息、
可注入故障的传输与确定性收敛演示；并新增**事件键稳定选路转发**
（在等价最低代价路径间为同一事件键稳定选出一条路径）。

## 环境

- Node.js **v26.8.1**（`node` 直接运行 TypeScript，使用内置可擦除类型语法）
- npm 11.19.0
- 无需安装 TypeScript 编译器或任何运行时依赖；离散事件仿真、PRNG、
  测试断言全部使用 Node 内置能力。

## 运行测试

```bash
npm test                                   # 等价于 node --test tests/
```

题单指定的基线校验命令同样可用：

```bash
node --test tests/convergence.test.ts tests/generation.test.ts tests/path-utils.test.ts
```

新增专项测试：

```bash
node --test tests/keyed-routing.test.ts
```

`npm test` 在断言失败时非零退出；所有临时数据均在本工作区内，使用本地合成
拓扑与调用方适配器（`Transport`），不依赖任何真实外部服务。

## 运行演示

```bash
npm run demo            # node demo/keyed-forward-demo.ts
```

演示构造「两条严格等价最低代价路径 + 一条更高成本路径」，记录一组事件键的
转发轨迹，断开一条等成本路径后展示只有原本走失效路径的键被重新分配、
其余键保留原轨迹；两条等价路径都失效时改走高成本路径；全部失效时返回
可定位断点。

## 公共入口（`src/index.ts`）

### 路由域

- `RoutingDomain`：单域路径向量状态机。核心方法：
  - `forward(destination, routingTable, attempt?, eventKey?)`
    - 省略 `eventKey`：沿用原有语义——从本域沿**当前单一选定路由**
      （`getSelected`）逐跳校验转发。
    - 传入 `eventKey`：在**已接受且当前可用**的**最低总代价**候选里，
      用会合哈希为该键稳定选出一条路径，之后沿这条路径逐跳执行原有校验
      （拥有者交付、本域在路径上、下一跳是活动邻居、无环）。
- `keyedSelectedPath(destination, eventKey)`：只读查询该键会选出的路径，不记录轨迹。
- `availableRankedCandidates(destination)`：已接受且当前可用的候选（按选路比较器排序）。
- `Federation`：多域编排器（会话建立/断开、整域重启、收敛驱动）。

### 纯函数（`src/path-utils.ts`）

- `stableHash(input)`：FNV-1a 32 位，跨进程/跨平台稳定。
- `rendezvousPick(eventKey, candidateIds)`：会合哈希选出一个标识。
- `pickKeyedCandidate(eventKey, ranked)`：仅在最低总代价候选中选出一条。
- 原有：`compareRanked`、`compareDomainIdSequence`、`isAcceptablePath`、
  `sameSelectedRoute`、`assertNonNegativeIntCost`。

### 轨迹

- `TraceLog.forwardTraces(destination)`：普通转发的轨迹。
- `TraceLog.keyedForwardTraces(destination)`：按事件键分别合成转发轨迹。

## 事件键选路语义

1. **候选来源**：只考虑「已接受」（通过会话代次/来源代次/版本/路径/连通性
   各道闸门）且「当前可用」（学习邻居会话活动、全路径连通）的候选。
2. **代价优先**：只在总代价 = 该目的地的最低总代价的候选集合内选路；
   成本更高的路径**永不参与**，仅当整组最低代价候选都失效后，才会轮到
   次低代价的那组（候选集合缩小 → 最低代价集重新计算）。
3. **稳定与顺序无关**：选中结果只依赖「事件键 + 候选标识集合」，
   与候选枚举/公告先后次序无关。
4. **最小扰动**：候选中移除一条时，只有原本选中它的键改选，其余键保持原选中。
5. **逐跳校验保留**：路径选定后，每一跳仍在该域执行原有校验；无法继续时返回
   带 `breakDomain`/`expectedNext`/`reason` 的可定位断点。

## 测试覆盖

- `tests/convergence.test.ts`、`tests/generation.test.ts`、`tests/path-utils.test.ts`：
  基线收敛、代次/版本防迟到、纯函数选路语义（题单指定校验命令）。
- `tests/forwarding.test.ts`、`tests/transport.test.ts`：
  逐跳转发/断点、丢弃/乱序/重复与摘要补齐。
- `tests/keyed-routing.test.ts`：事件键稳定选路、公告次序不变性、
  候选减少时最小扰动、高代价路径作为后备、逐跳校验断点、轨迹按键提取。
