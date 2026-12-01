# 跨区服务目录端点解析器

两个机房（网络区）互不相通却可以使用**相同网段**，因此服务目录里记录的裸
`ip:port` 必须结合**所属区**才能被正确解释。本模块从输入的“实例所属区 + 有方向、
带成本的转接关系”出发，解析每个跨区端点的可达性与最优往返路由。

## 规则

1. **地址按所属区解释**：地址对象始终带 `zoneId`；不同区里字面量相同的
   `ip:port` 是两个不同地址。同一区内地址唯一，跨区允许重复。
2. **去程与回程都可用才出现**：跨区实例只有同时存在
   “viewer 区 → 实例”的去程路径与“实例 → viewer 区”的回程路径，才会出现在查询结果里。
3. **最低成本往返组合**，裁决顺序为：
   1. 往返总成本最低；
   2. 平手时转接次数（链路条数）最少；
   3. 再平手时按路径上的配置编号 `configId` 序列做字典序裁决。
4. **输出首跳地址与目标身份**：
   - `firstHop`：调用方在本区把流量送达的第一个转接节点的地址（按 viewer 所属区解释）；
   - `targetIdentity`：继续转接所需的最终目标身份，即服务实例 id。
   - 两个实例挂在同一出口之后时首跳相同，但 `targetIdentity` 不同，因此仍各自可调用。
5. **动态变化**：撤掉回程上的一条转接关系后重新查询，能区分
   “还有其他可用组合的实例”与“真正不可达的实例”。拓扑对象本身不可变，
   变化通过装载新拓扑实现。

## 目录结构

```
src/
  address.js    地址模型：规范化、唯一键、带区格式化
  topology.js   不可变拓扑：区 / 转接节点 / 实例 / 有向带成本链路，含输入校验
  registry.js   拓扑注册中心（适配器），支持 replace / removeLink
  resolver.js   端点解析器：多源 Dijkstra + 全序标签（成本→跳数→配置编号）
  index.js      公共入口
test/           node:test 真实断言测试（17 个用例）
examples/       端到端运行示例
```

## 安装与测试

需要 Node.js >= 20（开发环境为 Node.js 26），无第三方依赖。

```bash
npm test        # node --test，断言失败时进程非零退出
node examples/basic-usage.js
```

## 使用

```js
import { Topology, TopologyRegistry, Resolver } from './src/index.js';

const topology = new Topology({
  zones: [{ id: 'dc-a' }, { id: 'dc-b' }],
  relays: [
    { id: 'eg-a', zoneId: 'dc-a', address: { zoneId: 'dc-a', ip: '10.0.0.1', port: 9000 } },
    // 与 eg-a 字面量相同，但属于 dc-b：靠 zoneId 区分
    { id: 'ing-b', zoneId: 'dc-b', address: { zoneId: 'dc-b', ip: '10.0.0.1', port: 9000 } },
  ],
  instances: [
    { id: 'svc-1', zoneId: 'dc-b', address: { zoneId: 'dc-b', ip: '10.0.0.10', port: 8080 } },
  ],
  links: [
    { configId: 1, from: 'eg-a', to: 'ing-b', cost: 5 }, // 去程
    { configId: 2, from: 'ing-b', to: 'svc-1', cost: 1 },
    { configId: 3, from: 'svc-1', to: 'eg-a', cost: 6 },  // 回程
  ],
});

const registry = new TopologyRegistry(topology);
const resolver = new Resolver(registry);

resolver.queryEndpoints('dc-a');
// [
//   {
//     instanceId: 'svc-1',
//     zoneId: 'dc-b',
//     firstHop: { zoneId: 'dc-a', ip: '10.0.0.1', port: 9000 },
//     firstHopFormatted: 'dc-a/10.0.0.1:9000',
//     firstRelayId: 'eg-a',
//     targetIdentity: 'svc-1',
//     transitRequired: true,
//     forward:    { cost: 6, hops: 2, configIds: [1, 2] },
//     returnPath: { cost: 6, hops: 1, configIds: [3] },
//     roundTrip:  { cost: 12, hops: 3, configIds: [1, 2, 3] },
//   },
// ]

// 盘点全部实例（含不可达原因：no-forward-association / no-return-association）
resolver.inspect('dc-a');

// 撤掉回程上的一条转接关系后重新查询（返回不可变更新后的新拓扑）
registry.removeLink(3);
resolver.queryEndpoints('dc-a'); // svc-1 不再出现
```

## 适配器接口

解析器只依赖一个实现 `getTopology(): Topology` 的对象，因此内存实现、文件目录或
远端服务都可以接入：

```js
const resolver = new Resolver({ getTopology: () => currentTopology });
```

## 算法说明

- 去程：以 viewer 区内所有转接节点为源点做多源 Dijkstra；
- 回程：以目标实例为源点做 Dijkstra，在 viewer 区转接节点中选最优落点；
- 路径标签为 `(总成本, 转接次数, configId 有序序列)` 的字典序，保证结果确定、
  可复现，且严格符合三级裁决顺序；
- 所有数据均为进程内可控数据，测试不依赖时钟、网络或文件系统状态。
