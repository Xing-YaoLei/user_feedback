/**
 * 拓扑模型。
 *
 * 输入：
 *  - zones：互不相通的网络区（机房）。区之间可以使用相同网段。
 *  - relays：转接节点（出口/入口/中转），每个节点属于且仅属于一个区，带一个区内地址。
 *  - instances：服务实例，同样按区归属，带一个区内地址。
 *  - links：有方向、带成本的转接关系，每条有唯一配置编号 configId。
 *
 * 拓扑对象本身不可变；需要“撤掉一条转接关系”这类变化时，使用 TopologyRegistry
 * 重新装载一份新拓扑（见 registry.js），解析器随后基于新拓扑重新查询。
 */

import { normalizeAddress, addressKey, formatAddress } from './address.js';

/**
 * @typedef {Object} TopologyInput
 * @property {Array<{id:string}>} zones
 * @property {Array<{id:string, zoneId:string, address:object}>} relays
 * @property {Array<{id:string, zoneId:string, address:object, name?:string}>} instances
 * @property {Array<{configId:number, from:string, to:string, cost:number}>} links
 */

export class Topology {
  /** @param {TopologyInput} input */
  constructor(input) {
    if (input === null || typeof input !== 'object') {
      throw new TypeError('topology input must be an object');
    }
    /** @type {Map<string, {id:string}>} */
    this.zones = new Map();
    /** @type {Map<string, {id:string, zoneId:string, address:object}>} */
    this.relays = new Map();
    /** @type {Map<string, {id:string, zoneId:string, address:object, name:string}>} */
    this.instances = new Map();
    /** @type {Map<number, {configId:number, from:string, to:string, cost:number}>} */
    this.links = new Map();
    /** nodeId -> 出边列表（邻接表） */
    this.adjacency = new Map();

    this._loadZones(input.zones);
    this._loadNodes('relay', input.relays);
    this._loadNodes('instance', input.instances);
    this._loadLinks(input.links);
  }

  _loadZones(zones) {
    if (!Array.isArray(zones)) {
      throw new TypeError('topology.zones must be an array');
    }
    for (const zone of zones) {
      if (zone === null || typeof zone !== 'object' || typeof zone.id !== 'string' || zone.id.length === 0) {
        throw new TypeError('each zone needs a non-empty string id');
      }
      if (this.zones.has(zone.id)) {
        throw new Error(`duplicate zone id: ${zone.id}`);
      }
      this.zones.set(zone.id, { id: zone.id });
    }
    if (this.zones.size === 0) {
      throw new Error('topology must contain at least one zone');
    }
  }

  _loadNodes(kind, nodes) {
    const table = kind === 'relay' ? this.relays : this.instances;
    if (!Array.isArray(nodes)) {
      throw new TypeError(`topology.${kind}s must be an array`);
    }
    const seenAddresses = new Set();
    for (const raw of nodes) {
      if (raw === null || typeof raw !== 'object') {
        throw new TypeError(`each ${kind} must be an object`);
      }
      const { id, zoneId } = raw;
      if (typeof id !== 'string' || id.length === 0) {
        throw new TypeError(`${kind} id must be a non-empty string`);
      }
      if (this.relays.has(id) || this.instances.has(id)) {
        throw new Error(`duplicate node id across relays/instances: ${id}`);
      }
      if (!this.zones.has(zoneId)) {
        throw new Error(`${kind} ${id} references unknown zone ${zoneId}`);
      }
      const address = normalizeAddress({ zoneId, ...raw.address });
      if (address.zoneId !== zoneId) {
        throw new Error(`${kind} ${id}: address.zoneId does not match node.zoneId`);
      }
      // 同一区内地址唯一；跨区允许相同网段、相同 ip:port。
      const key = addressKey(address);
      if (seenAddresses.has(key)) {
        throw new Error(`duplicate address ${formatAddress(address)} within zone ${zoneId}`);
      }
      seenAddresses.add(key);

      const node = kind === 'relay'
        ? { id, zoneId, address }
        : { id, zoneId, address, name: raw.name ?? id };
      table.set(id, node);
      this.adjacency.set(id, []);
    }
  }

  _loadLinks(links) {
    if (!Array.isArray(links)) {
      throw new TypeError('topology.links must be an array');
    }
    for (const raw of links) {
      if (raw === null || typeof raw !== 'object') {
        throw new TypeError('each link must be an object');
      }
      const { configId, from, to, cost } = raw;
      if (!Number.isInteger(configId) || configId <= 0) {
        throw new TypeError(`link configId must be a positive integer, got ${configId}`);
      }
      if (this.links.has(configId)) {
        throw new Error(`duplicate link configId: ${configId}`);
      }
      if (!this._hasNode(from)) {
        throw new Error(`link ${configId} references unknown source node ${from}`);
      }
      if (!this._hasNode(to)) {
        throw new Error(`link ${configId} references unknown target node ${to}`);
      }
      if (from === to) {
        throw new Error(`link ${configId} is a self-loop on ${from}`);
      }
      const costNum = Number(cost);
      if (!Number.isFinite(costNum) || costNum < 0) {
        throw new TypeError(`link ${configId} cost must be a non-negative finite number, got ${cost}`);
      }
      const link = { configId, from, to, cost: costNum };
      this.links.set(configId, link);
      this.adjacency.get(from).push(link);
    }
    // 邻接表按 configId 排序，保证遍历顺序确定。
    for (const edges of this.adjacency.values()) {
      edges.sort((a, b) => a.configId - b.configId);
    }
  }

  _hasNode(nodeId) {
    return this.relays.has(nodeId) || this.instances.has(nodeId);
  }

  /** 节点（relay 或 instance）统一视图 */
  getNode(nodeId) {
    return this.relays.get(nodeId) ?? this.instances.get(nodeId);
  }

  /**
   * 返回去掉指定 configId 后的新拓扑（不可变更新，原拓扑保持可用）。
   * @param {number} configId
   * @returns {Topology}
   */
  withoutLink(configId) {
    if (!this.links.has(configId)) {
      throw new Error(`cannot remove unknown link configId ${configId}`);
    }
    return new Topology({
      zones: [...this.zones.values()].map((z) => ({ id: z.id })),
      relays: [...this.relays.values()].map((r) => ({ id: r.id, zoneId: r.zoneId, address: { ...r.address } })),
      instances: [...this.instances.values()].map((i) => ({
        id: i.id,
        zoneId: i.zoneId,
        name: i.name,
        address: { ...i.address },
      })),
      links: [...this.links.values()]
        .filter((l) => l.configId !== configId)
        .map((l) => ({ ...l })),
    });
  }
}
