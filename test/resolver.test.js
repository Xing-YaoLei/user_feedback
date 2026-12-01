import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { Topology, TopologyRegistry, Resolver, addressKey, formatAddress } from '../src/index.js';
import {
  mainTopologyInput,
  hopsTieTopologyInput,
  configIdTieTopologyInput,
  costBeatsHopsTopologyInput,
} from './fixtures.js';

function buildResolver(input) {
  const registry = new TopologyRegistry(new Topology(input));
  return { registry, resolver: new Resolver(registry) };
}

function byId(endpoints) {
  return new Map(endpoints.map((endpoint) => [endpoint.instanceId, endpoint]));
}

describe('地址按所属区解释（相同网段）', () => {
  it('两个区里字面量相同的 ip:port 是不同地址', () => {
    const topology = new Topology(mainTopologyInput());
    const egA = topology.relays.get('eg-a').address;
    const ingB = topology.relays.get('ing-b').address;

    assert.deepEqual(
      { ip: egA.ip, port: egA.port },
      { ip: ingB.ip, port: ingB.port },
      '两侧地址字面量相同',
    );
    assert.notEqual(addressKey(egA), addressKey(ingB));
    assert.equal(formatAddress(egA), 'dc-a/10.0.0.1:9000');
    assert.equal(formatAddress(ingB), 'dc-b/10.0.0.1:9000');
  });

  it('同一区内重复地址被拒绝，跨区相同地址允许存在', () => {
    const input = mainTopologyInput();
    assert.throws(
      () =>
        new Topology({
          ...input,
          relays: [
            ...input.relays,
            { id: 'dup', zoneId: 'dc-a', address: { zoneId: 'dc-a', ip: '10.0.0.1', port: 9000 } },
          ],
        }),
      /duplicate address/,
    );
    assert.doesNotThrow(() => new Topology(mainTopologyInput()));
  });
});

describe('跨区端点：去程与回程都可用才出现', () => {
  const { resolver } = buildResolver(mainTopologyInput());
  const endpoints = resolver.queryEndpoints('dc-a');
  const index = byId(endpoints);

  it('结果只包含可达实例（svc-3 无回程、svc-5 无去程，均不出现）', () => {
    assert.deepEqual(
      endpoints.map((endpoint) => endpoint.instanceId),
      ['local-1', 'svc-1', 'svc-2'],
    );
    assert.ok(index.has('svc-1'));
    assert.ok(index.has('svc-2'));
    assert.ok(!index.has('svc-3'));
    assert.ok(!index.has('svc-5'));
  });

  it('inspect 能区分无去程与无回程两种不可达原因', () => {
    const report = new Map(resolver.inspect('dc-a').map((row) => [row.instanceId, row]));
    assert.equal(report.get('svc-1').reachable, true);
    assert.equal(report.get('svc-2').reachable, true);
    assert.equal(report.get('svc-3').reachable, false);
    assert.equal(report.get('svc-3').reason, 'no-return-association');
    assert.equal(report.get('svc-5').reachable, false);
    assert.equal(report.get('svc-5').reason, 'no-forward-association');
  });

  it('输出首跳地址（按 dc-a 解释）与继续转接的目标身份', () => {
    const svc1 = index.get('svc-1');
    assert.deepEqual(svc1.firstHop, { zoneId: 'dc-a', ip: '10.0.0.1', port: 9000 });
    assert.equal(svc1.firstHopFormatted, 'dc-a/10.0.0.1:9000');
    assert.equal(svc1.firstRelayId, 'eg-a');
    assert.equal(svc1.targetIdentity, 'svc-1');
    assert.equal(svc1.transitRequired, true);
  });

  it('两个实例经同一出口仍各自可调用：首跳相同、目标身份不同', () => {
    const svc1 = index.get('svc-1');
    const svc2 = index.get('svc-2');
    assert.equal(svc1.firstRelayId, svc2.firstRelayId);
    assert.equal(svc1.firstHopFormatted, svc2.firstHopFormatted);
    assert.notEqual(svc1.targetIdentity, svc2.targetIdentity);
    assert.equal(svc2.targetIdentity, 'svc-2');
  });

  it('往返成本 = 去程成本 + 回程成本，并暴露所用配置编号', () => {
    const svc1 = index.get('svc-1');
    // 去程 [1,2,3]=5+2+1；回程 [5,7]=1+5
    assert.deepEqual(svc1.forward, { cost: 8, hops: 3, configIds: [1, 2, 3] });
    assert.deepEqual(svc1.returnPath, { cost: 6, hops: 2, configIds: [5, 7] });
    assert.deepEqual(svc1.roundTrip, { cost: 14, hops: 5, configIds: [1, 2, 3, 5, 7] });

    // svc-2 选择更便宜的备用回程 [8,9]=5，而非 [6,7]=6
    const svc2 = index.get('svc-2');
    assert.deepEqual(svc2.returnPath, { cost: 5, hops: 2, configIds: [8, 9] });
    assert.equal(svc2.roundTrip.cost, 13);
  });

  it('本区实例直接返回区内地址，不需要转接', () => {
    const local = index.get('local-1');
    assert.equal(local.transitRequired, false);
    assert.equal(local.firstHopFormatted, 'dc-a/10.0.0.20:8080');
    assert.equal(local.targetIdentity, 'local-1');
    assert.equal(local.roundTrip.cost, 0);
  });

  it('从 dc-b 视角查询时，dc-b 实例是本区直连，dc-a 实例需要反向可达', () => {
    const fromB = byId(resolver.queryEndpoints('dc-b'));
    assert.deepEqual([...fromB.keys()].sort(), ['svc-1', 'svc-2', 'svc-3', 'svc-5']);
    assert.equal(fromB.get('svc-1').transitRequired, false);
    assert.equal(fromB.get('svc-1').firstHopFormatted, 'dc-b/10.0.0.10:8080');
    assert.ok(!fromB.has('local-1'), 'local-1 没有任何回程链路可达 dc-b');
  });
});

describe('撤掉回程转接关系后重新查询', () => {
  it('只有单一回程组合的实例变不可达，有备用组合的实例仍可达', () => {
    const { registry, resolver } = buildResolver(mainTopologyInput());

    // 撤掉 svc-1 回程上的关键转接关系 eg-b -> ing-a（configId 7）。
    registry.removeLink(7);

    const report = new Map(resolver.inspect('dc-a').map((row) => [row.instanceId, row]));
    const endpoints = byId(resolver.queryEndpoints('dc-a'));

    // svc-1 回程被彻底切断：真正不可达。
    assert.equal(report.get('svc-1').reachable, false);
    assert.equal(report.get('svc-1').reason, 'no-return-association');
    assert.ok(!endpoints.has('svc-1'));

    // svc-2 还留有备用回程 [8,9]：仍可调用，且自动改走备用组合。
    assert.equal(report.get('svc-2').reachable, true);
    const svc2 = endpoints.get('svc-2');
    assert.deepEqual(svc2.returnPath.configIds, [8, 9]);
    assert.deepEqual(svc2.roundTrip, { cost: 13, hops: 5, configIds: [1, 2, 4, 8, 9] });

    // 同出口的两个实例被正确区分：一个消失、一个保留。
    assert.ok(!endpoints.has('svc-1') && endpoints.has('svc-2'));
  });

  it('拓扑不可变：撤链前的解析结果不受影响', () => {
    const topology = new Topology(mainTopologyInput());
    const registry = new TopologyRegistry(topology);
    const resolver = new Resolver(registry);

    const before = byId(resolver.queryEndpoints('dc-a'));
    assert.ok(before.has('svc-1'));

    registry.removeLink(7);
    assert.notEqual(registry.getTopology(), topology);
    assert.ok(topology.links.has(7), '原始拓扑对象仍保留被移除的链路');
  });
});

describe('最低成本往返组合的裁决顺序', () => {
  it('成本平手时优先转接次数少的', () => {
    const { resolver } = buildResolver(hopsTieTopologyInput());
    const endpoint = byId(resolver.queryEndpoints('z1')).get('s1');
    assert.deepEqual(endpoint.forward.configIds, [100, 101]);
    assert.equal(endpoint.forward.hops, 2);
    assert.equal(endpoint.forward.cost, 6);
  });

  it('成本与跳数都平手时用配置编号裁决（字典序更小者胜）', () => {
    const { resolver } = buildResolver(configIdTieTopologyInput());
    const endpoint = byId(resolver.queryEndpoints('z1')).get('s1');
    assert.deepEqual(endpoint.forward.configIds, [300, 303]);
  });

  it('成本优先级最高：便宜的多跳路径胜过贵的少跳路径', () => {
    const { resolver } = buildResolver(costBeatsHopsTopologyInput());
    const endpoint = byId(resolver.queryEndpoints('z1')).get('s1');
    assert.deepEqual(endpoint.forward.configIds, [500, 501, 502]);
    assert.equal(endpoint.forward.cost, 3);
    assert.equal(endpoint.forward.hops, 3);
  });
});

describe('输入校验与适配器契约', () => {
  it('拒绝未知区、未知节点、重复 configId、非法成本', () => {
    const base = mainTopologyInput();
    assert.throws(() => new Resolver(new TopologyRegistry(new Topology(base))).queryEndpoints('nope'), /unknown viewer zone/);

    assert.throws(
      () => new Topology({ ...base, links: [...base.links, { configId: 1, from: 'eg-a', to: 'rb', cost: 1 }] }),
      /duplicate link configId/,
    );
    assert.throws(
      () => new Topology({ ...base, links: [...base.links, { configId: 999, from: 'ghost', to: 'rb', cost: 1 }] }),
      /unknown source node/,
    );
    assert.throws(
      () => new Topology({ ...base, links: base.links.map((l) => (l.configId === 1 ? { ...l, cost: -1 } : l)) }),
      /non-negative finite number/,
    );
  });

  it('解析器只依赖 getTopology 适配器接口', () => {
    let current = new Topology(mainTopologyInput());
    const customAdapter = { getTopology: () => current };
    const resolver = new Resolver(customAdapter);
    assert.ok(byId(resolver.queryEndpoints('dc-a')).has('svc-1'));

    current = current.withoutLink(7);
    assert.ok(!byId(resolver.queryEndpoints('dc-a')).has('svc-1'));
  });
});
