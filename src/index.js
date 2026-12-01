/**
 * 跨区服务目录端点解析器 —— 公共入口。
 *
 * @example
 * import { Topology, TopologyRegistry, Resolver, formatAddress } from './src/index.js';
 *
 * const registry = new TopologyRegistry(new Topology(topologyInput));
 * const resolver = new Resolver(registry);
 * const endpoints = resolver.queryEndpoints('dc-a');
 */

export { normalizeAddress, addressKey, formatAddress } from './address.js';
export { Topology } from './topology.js';
export { TopologyRegistry } from './registry.js';
export { Resolver } from './resolver.js';
