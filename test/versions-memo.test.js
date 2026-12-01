import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../src/index.js';
import { examplePath } from './helpers.js';
import { loadManifest, loadComponentsFromDirectory } from '../src/index.js';

/**
 * 题面条款：
 * - “组件可以同时引用某项的两个版本。”
 * - “假如版本相同且通过两条链到达，可以复用求值得到的同一个结果。”
 */

function utilV1() {
  return {
    name: 'lib/util',
    version: '1.0.0',
    location: 'components/lib-util-1.0.0.json',
    private: { mode: 'legacy' },
    public: {
      label: 'util-v1',
      payload: { major: 1, mode: { $ref: 'mode' } },
    },
  };
}

function utilV2() {
  return {
    name: 'lib/util',
    version: '2.0.0',
    location: 'components/lib-util-2.0.0.json',
    private: { mode: 'modern' },
    public: {
      label: 'util-v2',
      payload: { major: 2, mode: { $ref: 'mode' } },
    },
  };
}

test('同一组件名的两个版本可被同一根同时以不同别名引用，且各自私有作用域独立', () => {
  const root = {
    name: 'team/multi-version-root',
    version: '1.0.0',
    location: 'root.json',
    dependencies: {
      utilOld: 'lib/util@1.0.0',
      utilNew: { name: 'lib/util', version: '2.0.0' },
    },
    public: {
      oldLabel: { $ref: 'utilOld.label' },
      newLabel: { $ref: 'utilNew.label' },
      oldMode: { $ref: 'utilOld.payload.mode' },
      newMode: { $ref: 'utilNew.payload.mode' },
      oldPayload: { $ref: 'utilOld.payload' },
      newPayload: { $ref: 'utilNew.payload' },
      oldWhole: { $ref: 'utilOld' },
      newWhole: { $ref: 'utilNew' },
    },
  };

  const result = assemble(root, [utilV1(), utilV2()]);

  assert.equal(result.values.oldLabel, 'util-v1');
  assert.equal(result.values.newLabel, 'util-v2');
  assert.equal(result.values.oldMode, 'legacy');
  assert.equal(result.values.newMode, 'modern');
  assert.deepEqual(result.values.oldPayload, { major: 1, mode: 'legacy' });
  assert.deepEqual(result.values.newPayload, { major: 2, mode: 'modern' });

  // 两个版本是不同的求值结果对象
  assert.notEqual(result.values.oldWhole, result.values.newWhole);
  assert.notEqual(result.values.oldPayload, result.values.newPayload);

  // 图中同时存在两个版本节点
  const keys = result.graph.nodes.map((node) => node.key);
  assert.ok(keys.includes('lib/util@1.0.0'));
  assert.ok(keys.includes('lib/util@2.0.0'));
  assert.equal(result.stats.graphNodes, 3); // root + 两个版本
});

test('同版本经两条链（中间组件链 + 直连）到达：复用同一个求值结果（引用相等）', () => {
  const base = {
    name: 'shared/base',
    version: '1.0.0',
    location: 'diamond/base.json',
    private: { seed: 42 },
    public: {
      payload: { id: 'base-payload', n: 7, seed: { $ref: 'seed' }, nested: { ok: true } },
    },
  };
  const mid = {
    name: 'team/mid',
    version: '1.0.0',
    location: 'diamond/mid.json',
    dependencies: { base: 'shared/base@1.0.0' },
    public: {
      basePayload: { $ref: 'base.payload' },
      baseWhole: { $ref: 'base' },
    },
  };
  const root = {
    name: 'team/diamond-root',
    version: '1.0.0',
    location: 'diamond/app.json',
    dependencies: {
      mid: 'team/mid@1.0.0',
      base: 'shared/base@1.0.0',
    },
    public: {
      throughMid: { $ref: 'mid.basePayload' },
      direct: { $ref: 'base.payload' },
      midWhole: { $ref: 'mid.baseWhole' },
      baseWhole: { $ref: 'base' },
    },
  };

  const result = assemble(root, [base, mid]);

  // 核心复用承诺：两条链拿到的是同一个已求值对象
  assert.equal(result.values.throughMid, result.values.direct);
  assert.equal(result.values.midWhole, result.values.baseWhole);
  // 深层嵌套对象同样同一引用
  assert.equal(result.values.throughMid.nested, result.values.direct.nested);
  assert.equal(result.values.throughMid.seed, 42);

  // base 实例只完成了一次整体求值（root/mid/base 共 3 个组件实例）
  assert.equal(result.stats.componentEvaluations, 3);
  assert.ok(result.stats.componentCacheHits >= 2, `期望发生缓存复用，实际 hits=${result.stats.componentCacheHits}`);
});

test('同一版本通过两个不同别名直连：两条链的公开结果也是同一对象', () => {
  const shared = {
    name: 'shared/thing',
    version: '3.1.0',
    public: { config: { timeout: 1234, tags: ['a', 'b'] } },
  };
  const root = {
    name: 'team/twin-root',
    version: '1.0.0',
    dependencies: {
      first: 'shared/thing@3.1.0',
      second: { name: 'shared/thing', version: '3.1.0' },
    },
    public: {
      viaFirst: { $ref: 'first.config' },
      viaSecond: { $ref: 'second.config' },
      wholeFirst: { $ref: 'first' },
      wholeSecond: { $ref: 'second' },
    },
  };
  const result = assemble(root, [shared]);
  assert.equal(result.values.viaFirst, result.values.viaSecond);
  assert.equal(result.values.wholeFirst, result.values.wholeSecond);
  assert.deepEqual(result.values.viaFirst, { timeout: 1234, tags: ['a', 'b'] });
  assert.equal(result.stats.graphNodes, 2); // root + shared（按 name@version 去重）
});

test('随仓库提供的 examples/diamond 文件夹具端到端满足钻石复用', () => {
  const root = loadManifest(examplePath('diamond', 'diamond-app.json'));
  const registry = loadComponentsFromDirectory(examplePath('diamond'));
  const result = assemble(root, registry);
  assert.equal(result.ok, true);
  assert.equal(result.values.throughMid, result.values.direct);
  assert.equal(result.values.midWhole, result.values.baseWhole);
  assert.equal(result.values.direct.id, 'base-payload');
  assert.equal(result.values.direct.seed, 42);
});
