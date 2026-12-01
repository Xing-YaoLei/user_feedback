/**
 * 端到端使用示例：
 *   node examples/basic-usage.js
 *
 * 演示：相同网段的两个区、跨区端点查询、撤掉一条回程转接关系后重新查询。
 */

import { Topology, TopologyRegistry, Resolver } from '../src/index.js';
import { mainTopologyInput } from '../test/fixtures.js';

const registry = new TopologyRegistry(new Topology(mainTopologyInput()));
const resolver = new Resolver(registry);

function print(title, rows) {
  console.log(`\n== ${title} ==`);
  for (const row of rows) {
    if (row.reachable === false) {
      console.log(`  ${row.instanceId.padEnd(8)} 不可达 (${row.reason})`);
      continue;
    }
    const endpoint = row.endpoint;
    console.log(
      `  ${endpoint.instanceId.padEnd(8)} 首跳=${endpoint.firstHopFormatted}` +
        `  目标身份=${endpoint.targetIdentity}` +
        `  往返成本=${endpoint.roundTrip.cost}` +
        `  转接=${endpoint.roundTrip.hops}` +
        `  配置序列=[${endpoint.roundTrip.configIds.join(',')}]`,
    );
  }
}

print('撤链前：dc-a 视角的完整盘点', resolver.inspect('dc-a'));

// 撤掉 svc-1 回程上的关键转接关系（eg-b -> ing-a，configId 7）。
registry.removeLink(7);

print('撤掉 configId=7 后重新查询', resolver.inspect('dc-a'));

const stillReachable = resolver
  .queryEndpoints('dc-a')
  .map((endpoint) => endpoint.instanceId);
console.log(`\n查询接口实际返回的端点：[${stillReachable.join(', ')}]`);
