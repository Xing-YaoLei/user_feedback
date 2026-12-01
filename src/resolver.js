/**
 * 端点解析器。
 *
 * 核心规则（对应题面）：
 *  1. 目录地址按“所属区”解释：相同网段在不同区是不同地址，输出的首跳地址带区标注。
 *  2. 跨区端点只有在“去程可达”且“回程可达”时才出现在查询结果里。
 *  3. 选择总成本最低的往返组合；平手时转接次数少的优先；再平手用配置编号裁决。
 *  4. 输出首跳地址（viewer 所在区内可路由的地址）以及继续转接所需的目标身份。
 *  5. 两个实例共用同一出口时，目标身份（实例 id）不同，仍各自可调用。
 */

import { formatAddress } from './address.js';

/** 简单二叉最小堆；允许同一节点重复入堆，出堆时用 settled 集合丢弃过期项。 */
class MinHeap {
  constructor() {
    this._items = [];
  }

  get size() {
    return this._items.length;
  }

  push(item, label) {
    const items = this._items;
    items.push({ item, label });
    let i = items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (compareLabels(items[i].label, items[parent].label) >= 0) break;
      [items[i], items[parent]] = [items[parent], items[i]];
      i = parent;
    }
  }

  pop() {
    const items = this._items;
    if (items.length === 0) return undefined;
    const top = items[0];
    const last = items.pop();
    if (items.length > 0) {
      items[0] = last;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < items.length && compareLabels(items[left].label, items[smallest].label) < 0) {
          smallest = left;
        }
        if (right < items.length && compareLabels(items[right].label, items[smallest].label) < 0) {
          smallest = right;
        }
        if (smallest === i) break;
        [items[i], items[smallest]] = [items[smallest], items[i]];
        i = smallest;
      }
    }
    return top.item;
  }
}

/**
 * 路径标签（全序）：
 *   [总成本, 转接次数, 去程/回程经过的 configId 序列（按路径顺序）]
 * 依次比较：成本 -> 次数 -> 配置编号字典序。
 */
function compareLabels(a, b) {
  if (a.cost !== b.cost) return a.cost < b.cost ? -1 : 1;
  if (a.hops !== b.hops) return a.hops < b.hops ? -1 : 1;
  const seqA = a.configIds;
  const seqB = b.configIds;
  const len = Math.min(seqA.length, seqB.length);
  for (let i = 0; i < len; i += 1) {
    if (seqA[i] !== seqB[i]) return seqA[i] < seqB[i] ? -1 : 1;
  }
  return seqA.length - seqB.length;
}

/** 两条路径拼成往返后的标签。 */
function roundTripLabel(forward, backward) {
  return {
    cost: forward.cost + backward.cost,
    hops: forward.hops + backward.hops,
    configIds: [...forward.configIds, ...backward.configIds],
  };
}

export class Resolver {
  /**
   * @param {{getTopology(): import('./topology.js').Topology}} registry
   *        拓扑适配器，至少实现 getTopology()
   */
  constructor(registry) {
    if (registry === null || typeof registry !== 'object' || typeof registry.getTopology !== 'function') {
      throw new TypeError('Resolver requires a registry adapter with getTopology()');
    }
    this._registry = registry;
  }

  /**
   * 查询某个区（viewer 所在区）可见的服务目录。
   * @param {string} viewerZoneId
   * @returns {Array<object>} 仅包含可达端点，按实例 id 排序
   */
  queryEndpoints(viewerZoneId) {
    const topology = this._registry.getTopology();
    if (!topology.zones.has(viewerZoneId)) {
      throw new Error(`unknown viewer zone: ${viewerZoneId}`);
    }

    const viewerRelayIds = this._viewerRelayIds(topology, viewerZoneId);
    const forwardTable = this._shortestPaths(topology, viewerRelayIds);

    return [...topology.instances.values()]
      .map((instance) => this._resolveOne(topology, viewerZoneId, instance, forwardTable, viewerRelayIds))
      .filter((entry) => entry !== null)
      .sort((a, b) => (a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0));
  }

  /**
   * 盘点所有实例的可达性（含不可达原因），用于区分“还有其他组合”与“真正不可达”。
   * @param {string} viewerZoneId
   */
  inspect(viewerZoneId) {
    const topology = this._registry.getTopology();
    if (!topology.zones.has(viewerZoneId)) {
      throw new Error(`unknown viewer zone: ${viewerZoneId}`);
    }
    const viewerRelayIds = this._viewerRelayIds(topology, viewerZoneId);
    const forwardTable = this._shortestPaths(topology, viewerRelayIds);

    return [...topology.instances.values()]
      .map((instance) => {
        const entry = this._resolveOne(topology, viewerZoneId, instance, forwardTable, viewerRelayIds);
        if (entry !== null) {
          return {
            instanceId: instance.id,
            name: instance.name,
            zoneId: instance.zoneId,
            reachable: true,
            reason: null,
            endpoint: entry,
          };
        }
        let reason;
        if (instance.zoneId === viewerZoneId) {
          reason = 'local-instance-without-local-relay';
        } else if (!forwardTable.has(instance.id)) {
          reason = 'no-forward-association';
        } else {
          reason = 'no-return-association';
        }
        return {
          instanceId: instance.id,
          name: instance.name,
          zoneId: instance.zoneId,
          reachable: false,
          reason,
          endpoint: null,
        };
      })
      .sort((a, b) => (a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0));
  }

  _viewerRelayIds(topology, viewerZoneId) {
    return [...topology.relays.values()]
      .filter((relay) => relay.zoneId === viewerZoneId)
      .map((relay) => relay.id);
  }

  /**
   * 多源 Dijkstra：从 sources 中的任一节点出发（源点自身标签为零成本零跳），
   * 求每个可达节点的最优路径标签与前驱链路。
   *
   * @returns {Map<string, {label:{cost:number,hops:number,configIds:number[]}, prevLink:object|null}>}
   */
  _shortestPaths(topology, sources) {
    const best = new Map();
    const settled = new Set();
    const heap = new MinHeap();

    for (const sourceId of sources) {
      const rootLabel = { cost: 0, hops: 0, configIds: [] };
      if (!best.has(sourceId) || compareLabels(rootLabel, best.get(sourceId).label) < 0) {
        best.set(sourceId, { label: rootLabel, prevLink: null });
        heap.push(sourceId, rootLabel);
      }
    }

    while (heap.size > 0) {
      const nodeId = heap.pop();
      if (settled.has(nodeId)) continue;
      settled.add(nodeId);
      const current = best.get(nodeId);

      for (const link of topology.adjacency.get(nodeId) ?? []) {
        if (settled.has(link.to)) continue;
        const candidate = {
          cost: current.label.cost + link.cost,
          hops: current.label.hops + 1,
          configIds: [...current.label.configIds, link.configId],
        };
        const existing = best.get(link.to);
        if (!existing || compareLabels(candidate, existing.label) < 0) {
          best.set(link.to, { label: candidate, prevLink: link });
          heap.push(link.to, candidate);
        }
      }
    }

    return best;
  }

  /** 沿前驱表从目标节点还原有序 link 序列。 */
  _reconstructLinks(table, targetId) {
    const links = [];
    let nodeId = targetId;
    for (;;) {
      const record = table.get(nodeId);
      if (!record || !record.prevLink) break;
      links.push(record.prevLink);
      nodeId = record.prevLink.from;
    }
    return links.reverse();
  }

  _resolveOne(topology, viewerZoneId, instance, forwardTable, viewerRelayIds) {
    // 本区实例：不经跨区转接，直接给出它在本区内的地址。
    if (instance.zoneId === viewerZoneId) {
      if (viewerRelayIds.length === 0) return null; // 区内没有任何转接节点时无法建立调用面
      return {
        instanceId: instance.id,
        name: instance.name,
        zoneId: instance.zoneId,
        firstHop: { ...instance.address },
        firstHopFormatted: formatAddress(instance.address),
        firstRelayId: null,
        targetIdentity: instance.id,
        transitRequired: false,
        forward: { cost: 0, hops: 0, configIds: [] },
        returnPath: { cost: 0, hops: 0, configIds: [] },
        roundTrip: { cost: 0, hops: 0, configIds: [] },
      };
    }

    // 跨区实例：去程与回程必须同时存在可用关联。
    const forwardRecord = forwardTable.get(instance.id);
    if (!forwardRecord) return null;

    const backwardTable = this._shortestPaths(topology, [instance.id]);
    let bestReturnId = null;
    for (const relayId of viewerRelayIds) {
      const record = backwardTable.get(relayId);
      if (!record) continue;
      if (bestReturnId === null || compareLabels(record.label, backwardTable.get(bestReturnId).label) < 0) {
        bestReturnId = relayId;
      }
    }
    if (bestReturnId === null) return null;

    const returnRecord = backwardTable.get(bestReturnId);
    const forwardLinks = this._reconstructLinks(forwardTable, instance.id);
    const returnLinks = this._reconstructLinks(backwardTable, bestReturnId);
    const firstLink = forwardLinks[0];
    // 首跳是调用方在本区把流量送达的第一个转接节点（路径的源点），
    // 其地址按 viewer 所属区解释；firstLink.to 是对端区节点，不属于首跳。
    const firstRelay = topology.getNode(firstLink.from);

    return {
      instanceId: instance.id,
      name: instance.name,
      zoneId: instance.zoneId,
      // 首跳地址：viewer 区内第一跳转接节点的地址，按 viewer 所属区解释。
      firstHop: { ...firstRelay.address },
      firstHopFormatted: formatAddress(firstRelay.address),
      firstRelayId: firstRelay.id,
      // 继续转接所需的目标身份：最终要送达的服务实例标识，出口据此继续转发。
      targetIdentity: instance.id,
      transitRequired: true,
      forward: this._pathSummary(forwardRecord.label, forwardLinks),
      returnPath: this._pathSummary(returnRecord.label, returnLinks),
      roundTrip: this._pathSummary(
        roundTripLabel(forwardRecord.label, returnRecord.label),
        [...forwardLinks, ...returnLinks],
      ),
    };
  }

  _pathSummary(label, links) {
    return {
      cost: label.cost,
      hops: label.hops,
      configIds: links.map((link) => link.configId),
    };
  }
}
