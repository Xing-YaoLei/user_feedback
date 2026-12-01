/**
 * 可控测试数据。
 *
 * 主夹具：dc-a 与 dc-b 两个互不相通的网络区使用相同网段 10.0.0.0/24；
 * 两个服务实例 svc-1 / svc-2 挂在同一出口 eg-a 之后；
 * svc-1 仅有一条回程链路组合，svc-2 另有备用回程；
 * svc-3 只有去程没有回程；svc-5 连去程都没有。
 */

export function mainTopologyInput() {
  return {
    zones: [{ id: 'dc-a' }, { id: 'dc-b' }],
    relays: [
      // dc-a 侧：两个出口 + 一个回程入口
      { id: 'eg-a', zoneId: 'dc-a', address: { zoneId: 'dc-a', ip: '10.0.0.1', port: 9000 } },
      { id: 'eg-a2', zoneId: 'dc-a', address: { zoneId: 'dc-a', ip: '10.0.0.2', port: 9000 } },
      { id: 'ing-a', zoneId: 'dc-a', address: { zoneId: 'dc-a', ip: '10.0.0.3', port: 9000 } },
      // dc-b 侧：入口地址与 eg-a 字面量完全相同（同网段），但所属区不同
      { id: 'ing-b', zoneId: 'dc-b', address: { zoneId: 'dc-b', ip: '10.0.0.1', port: 9000 } },
      { id: 'rb', zoneId: 'dc-b', address: { zoneId: 'dc-b', ip: '10.0.0.9', port: 9000 } },
      { id: 'eg-b', zoneId: 'dc-b', address: { zoneId: 'dc-b', ip: '10.0.0.2', port: 9000 } },
    ],
    instances: [
      { id: 'local-1', zoneId: 'dc-a', name: 'local-service', address: { zoneId: 'dc-a', ip: '10.0.0.20', port: 8080 } },
      { id: 'svc-1', zoneId: 'dc-b', name: 'shared-egress-service-1', address: { zoneId: 'dc-b', ip: '10.0.0.10', port: 8080 } },
      { id: 'svc-2', zoneId: 'dc-b', name: 'shared-egress-service-2', address: { zoneId: 'dc-b', ip: '10.0.0.11', port: 8080 } },
      { id: 'svc-3', zoneId: 'dc-b', name: 'forward-only-service', address: { zoneId: 'dc-b', ip: '10.0.0.12', port: 8080 } },
      { id: 'svc-5', zoneId: 'dc-b', name: 'isolated-service', address: { zoneId: 'dc-b', ip: '10.0.0.15', port: 8080 } },
    ],
    links: [
      // —— 去程 dc-a -> dc-b ——
      { configId: 1, from: 'eg-a', to: 'ing-b', cost: 5 },
      { configId: 2, from: 'ing-b', to: 'rb', cost: 2 },
      { configId: 3, from: 'rb', to: 'svc-1', cost: 1 },
      { configId: 4, from: 'rb', to: 'svc-2', cost: 1 },
      { configId: 14, from: 'rb', to: 'svc-3', cost: 1 },
      // 备用去程（成本更高，用于证明选择器取最优）
      { configId: 11, from: 'eg-a2', to: 'ing-b', cost: 6 },
      { configId: 12, from: 'eg-a2', to: 'rb', cost: 8 },
      { configId: 13, from: 'eg-a', to: 'rb', cost: 9 },
      // —— 回程 dc-b -> dc-a ——
      { configId: 5, from: 'svc-1', to: 'eg-b', cost: 1 },
      { configId: 6, from: 'svc-2', to: 'eg-b', cost: 1 },
      { configId: 7, from: 'eg-b', to: 'ing-a', cost: 5 },
      // svc-2 的备用回程：总成本 5，低于经 eg-b 的 6
      { configId: 8, from: 'svc-2', to: 'rb', cost: 1 },
      { configId: 9, from: 'rb', to: 'ing-a', cost: 4 },
    ],
  };
}

/** 成本平手、转接次数不同：2 跳路径应胜过 3 跳路径。 */
export function hopsTieTopologyInput() {
  return {
    zones: [{ id: 'z1' }, { id: 'z2' }],
    relays: [
      { id: 'r1', zoneId: 'z1', address: { zoneId: 'z1', ip: '1.0.0.1', port: 9000 } },
      { id: 'm1', zoneId: 'z2', address: { zoneId: 'z2', ip: '2.0.0.1', port: 9000 } },
      { id: 'm2', zoneId: 'z2', address: { zoneId: 'z2', ip: '2.0.0.2', port: 9000 } },
      { id: 'x', zoneId: 'z2', address: { zoneId: 'z2', ip: '2.0.0.3', port: 9000 } },
    ],
    instances: [
      { id: 's1', zoneId: 'z2', address: { zoneId: 'z2', ip: '2.0.0.9', port: 8080 } },
    ],
    links: [
      // 路径 A：2 跳，总成本 6
      { configId: 100, from: 'r1', to: 'm1', cost: 3 },
      { configId: 101, from: 'm1', to: 's1', cost: 3 },
      // 路径 B：3 跳，总成本 6
      { configId: 102, from: 'r1', to: 'm2', cost: 2 },
      { configId: 103, from: 'm2', to: 'x', cost: 2 },
      { configId: 104, from: 'x', to: 's1', cost: 2 },
      // 共享回程
      { configId: 200, from: 's1', to: 'r1', cost: 1 },
    ],
  };
}

/** 成本与跳数都平手：配置编号字典序更小的路径胜出。 */
export function configIdTieTopologyInput() {
  return {
    zones: [{ id: 'z1' }, { id: 'z2' }],
    relays: [
      { id: 'r1', zoneId: 'z1', address: { zoneId: 'z1', ip: '1.0.0.1', port: 9000 } },
      { id: 'm1', zoneId: 'z2', address: { zoneId: 'z2', ip: '2.0.0.1', port: 9000 } },
      { id: 'm2', zoneId: 'z2', address: { zoneId: 'z2', ip: '2.0.0.2', port: 9000 } },
    ],
    instances: [
      { id: 's1', zoneId: 'z2', address: { zoneId: 'z2', ip: '2.0.0.9', port: 8080 } },
    ],
    links: [
      // 路径 A：[300, 303]，成本 4
      { configId: 300, from: 'r1', to: 'm1', cost: 2 },
      { configId: 303, from: 'm1', to: 's1', cost: 2 },
      // 路径 B：[301, 302]，成本 4
      { configId: 301, from: 'r1', to: 'm2', cost: 2 },
      { configId: 302, from: 'm2', to: 's1', cost: 2 },
      { configId: 400, from: 's1', to: 'r1', cost: 1 },
    ],
  };
}

/** 低成本多跳路径应胜过高成本少跳路径（成本优先级最高）。 */
export function costBeatsHopsTopologyInput() {
  return {
    zones: [{ id: 'z1' }, { id: 'z2' }],
    relays: [
      { id: 'r1', zoneId: 'z1', address: { zoneId: 'z1', ip: '1.0.0.1', port: 9000 } },
      { id: 'a1', zoneId: 'z2', address: { zoneId: 'z2', ip: '2.0.0.1', port: 9000 } },
      { id: 'a2', zoneId: 'z2', address: { zoneId: 'z2', ip: '2.0.0.2', port: 9000 } },
      { id: 'b1', zoneId: 'z2', address: { zoneId: 'z2', ip: '2.0.0.4', port: 9000 } },
    ],
    instances: [
      { id: 's1', zoneId: 'z2', address: { zoneId: 'z2', ip: '2.0.0.9', port: 8080 } },
    ],
    links: [
      // 便宜但 3 跳：总成本 3
      { configId: 500, from: 'r1', to: 'a1', cost: 1 },
      { configId: 501, from: 'a1', to: 'a2', cost: 1 },
      { configId: 502, from: 'a2', to: 's1', cost: 1 },
      // 贵但 2 跳：总成本 6
      { configId: 510, from: 'r1', to: 'b1', cost: 5 },
      { configId: 511, from: 'b1', to: 's1', cost: 1 },
      { configId: 600, from: 's1', to: 'r1', cost: 1 },
    ],
  };
}
