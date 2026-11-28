# 联邦消息桥内核（Federated Bridge Kernel）

一个运行在 Node.js 上、零运行时依赖的 TypeScript 联邦消息桥内核。事件可经多条
跨集群桥到达本地，内核保证：**同一事件只入本地总线一次、转发全程身份不变、
回环方向被拦截、目标侧幂等接纳、重启后只补发未确认方向**。

## 运行环境与验证入口

- Node.js ≥ 22.6（开发验证使用 Node v26.8.1），使用 Node 内置的
  [strip-types](https://nodejs.org/api/typescript.md) 直接运行 `.ts`，
  **不需要安装 TypeScript 编译器或任何第三方依赖**。
- 一键验证（真实断言 + 菱形/回边/崩溃/确认丢失等交错场景，失败时非零退出）：

```bash
npm test
```

测试使用本地合成数据与进程内适配器，不访问任何真实外部服务；临时状态文件
写在系统临时目录，测试结束自动清理。

## 目录与模块入口

| 模块 | 职责 |
| --- | --- |
| `src/identity.ts` | 原始身份、身份规范键、载荷指纹、**稳定转发 ID** 的确定性派生 |
| `src/envelope.ts` | 桥接信封与主题稳定资源 ID（`cluster/topicStableId`） |
| `src/mapping.ts` | 一轮桥会话内**固定**的有限映射表与邻接关系；显示名与稳定 ID 解耦 |
| `src/storage.ts` | 状态存储抽象、JSON 文件原子写（tmp+rename）、故障注入存储 |
| `src/local-bus.ts` | 本地总线接口与复合键幂等的记录式总线 |
| `src/adapter.ts` | 目标适配器接口、记录式/故障适配器（按稳定转发 ID 幂等） |
| `src/bridge-link.ts` | 进程内桥链接：把两个内核按桥方向接起来，透传身份与访问路径 |
| `src/kernel.ts` | 内核本体：去重、冲突、回环、方向调和、原子提交、幂等补发 |
| `src/index.ts` | 统一导出入口 |
| `test/*.test.ts` | 9 个测试文件、19 个用例（Node 内置 test runner） |

## 核心模型

### 原始身份（转发中始终不变）

```ts
interface OriginalIdentity {
  originCluster: string;   // 来源集群
  topicStableId: string;   // 主题稳定 ID（改名不变）
  partition: number;       // 分区
  epoch: number;           // 代次
  offset: number;          // offset
}
```

- 应用只能通过可信入口 `kernel.publish({ identity, ... })` 铸造身份；
  内核**从不读取载荷中的来源字段**，桥也没有任何重铸身份的能力。
- 身份规范键：`originCluster#topicStableId#partition#epoch#offset`。
- 显示主题名只存在于映射表中，可随桥不同而不同，**不参与任何去重**。

### 稳定资源 ID 与已访问路径

- 资源 ID 形如 `A/a.orders`，全局定位「某集群上的某主题稳定 ID」。
- 信封 `visitedPath` 只携带**此前已访问**的资源；内核接纳时把本地资源
  并入并集。目标资源若已在并集中，该方向立即停止并写入回环记录。

### 复合键去重与冲突

本地接纳记录的复合键 = `原始身份键 + 本地主题稳定 ID`：

- 同一事件经两条桥落到**同一**本地稳定主题 → 第二次为 `duplicate`，
  只合并访问路径并集与到达桥轨迹，总线不重复投递；
- 两个不同来源主题即使显示名完全相同，只要稳定 ID 不同就各自保留；
- 身份相同但载荷 SHA-256 不同 → `conflict`，保留首份载荷、标记冲突、
  不二次投递，冲突状态持久化。

### 稳定转发 ID 与幂等补发

```
forwardId = sha256({ identityKey, bridgeId, targetRid })
```

- 同一事件朝同一目标的转发，无论重试或重启多少次，`forwardId` 不变；
  目标适配器据此去重（`accept` 返回 `true`=首次接纳，`false`=去重命中）。
- `publish`/`receive` 在**同一次原子落盘**里写入接纳记录与全部转发待办，
  落盘成功后才确认输入、再投递本地总线。
- `driveForwarding()` 只触碰 `pending` 方向；确认落盘失败会回退为待办。
  重启或确认丢失后的补发在对端只命中幂等去重，不会二次接纳。

## 最小用法

```ts
import {
  BridgeKernel, SessionTopology, JsonFileStore,
  RecordingBus, RecordingAdapter, topicRid,
} from './src/index.ts';

const topology = new SessionTopology('L', [{
  bridgeId: 'lr',
  peerCluster: 'R',
  mappings: [{
    incomingRid: topicRid('R', 'r.thing'),
    localTopicStableId: 'l.thing',
    localDisplayName: '任意显示名',
  }],
  adjacency: { 'l.thing': [topicRid('R', 'r.thing')] },
}]);

const kernel = new BridgeKernel(
  'L', topology,
  new JsonFileStore('./state.json'),
  new RecordingBus(),
  [new RecordingAdapter('lr')],
);

// 可信入口：身份显式铸造，载荷来源字段被忽略
kernel.publish({
  identity: { originCluster: 'L', topicStableId: 'l.thing', partition: 0, epoch: 1, offset: 1 },
  payload: new TextEncoder().encode('hello'),
  localTopicStableId: 'l.thing',
});

// 驱动所有未确认方向（已确认的不会重发）
kernel.driveForwarding();
```

## 测试覆盖与题目不变量对照

| 测试文件 | 覆盖的要求 |
| --- | --- |
| `diamond.test.ts` | 菱形多路径只投递一次、路径并集、回边拦截、新目标继续转发、身份全程不变、重复驱动幂等 |
| `two-sources.test.ts` | 两个来源主题映射成同一显示名，按稳定 ID 端到端各自保留 |
| `mapping.test.ts` | 有限映射表、未登记资源拒绝、会话间改名不改变去重身份 |
| `merge-loop.test.ts` | 多路径合并后新出现的回环撤销挂起待办，只留回环记录 |
| `conflict.test.ts` | 同身份不同载荷返回冲突、首份载荷保留、不同 offset 互不冲突 |
| `trusted.test.ts` | 可信入口铸造身份、载荷伪造来源字段被忽略、桥无权重铸身份 |
| `persistence.test.ts` | 原子落盘后确认、重启补发、确认丢失幂等、故障适配器重试、总线崩溃恢复、回环持久化 |
| `restart-e2e.test.ts` | 菱形走到一半整簇重启，恢复后轨迹与一气呵成等价 |
| `identity-invariants.test.ts` | 稳定转发 ID 确定性、冲突标记持久化 |

## 设计边界

- 一轮桥会话内映射与邻接固定；主题改显示名需开启新会话，历史去重身份
  不受影响（见 `mapping.test.ts` 的改名用例）。
- 存储抽象为 `StateStore` 接口，生产环境可替换为事务型数据库实现，
  内核要求其 `save` 对单次状态提供原子可见性。
