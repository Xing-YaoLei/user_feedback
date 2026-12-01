/**
 * 拓扑注册中心（适配器）。
 *
 * 解析器只依赖这里暴露的 getTopology()，不关心数据来自内存、文件还是远端。
 * 测试用内存实现 + 可控数据来制造“撤掉回程转接关系后重新查询”的情形。
 */

import { Topology } from './topology.js';

export class TopologyRegistry {
  /** @param {Topology} topology 初始拓扑 */
  constructor(topology) {
    if (!(topology instanceof Topology)) {
      throw new TypeError('TopologyRegistry requires a Topology instance');
    }
    /** @type {Topology} */
    this._topology = topology;
  }

  /** 当前生效的拓扑 */
  getTopology() {
    return this._topology;
  }

  /** 整体替换为一份新拓扑（例如外部目录推送了新版本） */
  replace(topology) {
    if (!(topology instanceof Topology)) {
      throw new TypeError('replace() requires a Topology instance');
    }
    this._topology = topology;
  }

  /** 撤掉一条转接关系，返回被移除的 configId */
  removeLink(configId) {
    this._topology = this._topology.withoutLink(configId);
    return configId;
  }
}
