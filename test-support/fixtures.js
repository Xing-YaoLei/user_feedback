/**
 * 测试共享的场景规格（全部为工作区内的可控数据）。
 */

/**
 * headline：6 实例 / 2 组，x 同时属于两组；
 * rg-a 4 成员（a1,a2,a3,x）下限 2、并行 2；
 * rg-b 3 成员（b1,b2,x）下限 1、并行 2。
 */
export const headlineSpec = {
  priorityOrder: ['a1', 'a2', 'x', 'b1', 'a3', 'b2'],
  instances: [
    { id: 'a1', groups: ['rg-a'] },
    { id: 'a2', groups: ['rg-a'] },
    { id: 'a3', groups: ['rg-a'] },
    { id: 'b1', groups: ['rg-b'] },
    { id: 'b2', groups: ['rg-b'] },
    { id: 'x', groups: ['rg-a', 'rg-b'] },
  ],
  groups: {
    'rg-a': { minReady: 2, maxParallel: 2 },
    'rg-b': { minReady: 1, maxParallel: 2 },
  },
};

/**
 * independent：两个互不相交的组，各 2 成员、下限 1、并行 1。
 * 用于验证“gA 中实例失败后，gA 剩余实例被下限卡死，而无关的 gB 仍可推进”。
 */
export const independentSpec = {
  priorityOrder: ['a1', 'a2', 'b1', 'b2'],
  instances: [
    { id: 'a1', groups: ['gA'] },
    { id: 'a2', groups: ['gA'] },
    { id: 'b1', groups: ['gB'] },
    { id: 'b2', groups: ['gB'] },
  ],
  groups: {
    gA: { minReady: 1, maxParallel: 1 },
    gB: { minReady: 1, maxParallel: 1 },
  },
};

/** floorLock：组下限等于成员数，任何单个实例进入更新都会破坏下限 -> 全局硬卡点。 */
export const floorLockSpec = {
  priorityOrder: ['a', 'b'],
  instances: [
    { id: 'a', groups: ['g'] },
    { id: 'b', groups: ['g'] },
  ],
  groups: { g: { minReady: 2, maxParallel: 2 } },
};

/** capOne：下限 0、并行上限 1，用于验证在途实例占用并行名额。 */
export const capOneSpec = {
  priorityOrder: ['p1', 'p2', 'p3'],
  instances: [
    { id: 'p1', groups: ['g'] },
    { id: 'p2', groups: ['g'] },
    { id: 'p3', groups: ['g'] },
  ],
  groups: { g: { minReady: 0, maxParallel: 1 } },
};

/**
 * crossCoupling：x 同时属于 g1/g2，两组并行上限都为 1。
 * 优先序 a(g1) > c(g2) > x(双组) > b(g1) > d(g2)，
 * 贪心跳过 x 时应同时给出 g1、g2 两个 max-parallel 卡点。
 */
export const crossCouplingSpec = {
  priorityOrder: ['a', 'c', 'x', 'b', 'd'],
  instances: [
    { id: 'x', groups: ['g1', 'g2'] },
    { id: 'a', groups: ['g1'] },
    { id: 'b', groups: ['g1'] },
    { id: 'c', groups: ['g2'] },
    { id: 'd', groups: ['g2'] },
  ],
  groups: {
    g1: { minReady: 1, maxParallel: 1 },
    g2: { minReady: 1, maxParallel: 1 },
  },
};

/** rolling3：经典 3 节点组、下限 2（任意时刻至多 1 个离开就绪）。 */
export const rolling3Spec = {
  priorityOrder: ['n1', 'n2', 'n3'],
  instances: [
    { id: 'n1', groups: ['r'] },
    { id: 'n2', groups: ['r'] },
    { id: 'n3', groups: ['r'] },
  ],
  groups: { r: { minReady: 2, maxParallel: 3 } },
};

export const ok = (instanceId, extra = {}) => ({ instanceId, ok: true, ...extra });
export const fail = (instanceId, error = 'simulated failure') => ({ instanceId, ok: false, error });
