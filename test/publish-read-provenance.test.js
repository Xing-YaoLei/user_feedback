import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigPackage, ManualClock, ChainProblemError } from '../src/index.js';
import { withTempData, createTestPkg, T0 } from './helpers.js';

describe('发布钉版本与运行时来源解释', () => {
  test('草稿用 latest 引用：发布时整条链钉到具体版本并固定组合', async () => {
    await withTempData('pin', async (dir) => {
      const clock = new ManualClock(T0);
      const pkg = createTestPkg(dir, clock);

      await pkg.publishFragment({
        name: 'team.db',
        version: '1.0.0',
        content: { host: 'db-old.example', port: 5432, pool: 8 },
        refs: [],
      });
      await pkg.publishFragment({
        name: 'team.cache',
        version: '1.0.0',
        content: { ttlSeconds: 60 },
        refs: [],
      });
      // 第二层片段也以 latest 引用第一层
      await pkg.publishFragment({
        name: 'team.db-gateway',
        version: '1.0.0',
        content: { enabled: true },
        refs: [{ name: 'team.db', spec: 'latest', mount: 'db' }, { name: 'team.cache', spec: 'latest', mount: 'cache' }],
      });

      const result = await pkg.publishPackage({
        appId: 'shop',
        values: { service: 'shop', replicas: 3 },
        refs: [{ name: 'team.db-gateway', spec: 'latest', mount: 'gw' }],
      });

      const release = result.release;
      // 钉定图中所有节点都是具体版本（按字符串字典序）
      const labels = release.graph.nodes.map((n) => `${n.name}@${n.version}`).sort();
      assert.deepEqual(labels, [
        'team.cache@1.0.0',
        'team.db-gateway@1.0.0',
        'team.db@1.0.0',
      ]);
      // 原始引用声明仍保留 latest（可追溯草稿意图），边指向钉定节点
      const rootEdge = release.graph.edges.find((e) => e.from === 'root');
      assert.equal(rootEdge.ref.spec, 'latest');
      const pinnedNode = release.graph.nodes.find((n) => n.id === rootEdge.to);
      assert.equal(pinnedNode.version, '1.0.0');
      // pins 摘要
      assert.ok(release.pins.some((p) => p.name === 'team.db' && p.version === '1.0.0'));

      // 后来发布 team.db 新版本：已发布记录的钉定组合不变
      clock.advance(1000);
      await pkg.publishFragment({ name: 'team.db', version: '2.0.0', content: { host: 'db-new.example' } });
      const reread = pkg.store.getRelease(release.id);
      assert.deepEqual(reread.pins, release.pins);
      const dbNode = reread.graph.nodes.find((n) => n.name === 'team.db');
      assert.equal(dbNode.version, '1.0.0');
    });
  });

  test('运行时包逐值可解释：值来自哪个版本的哪一处及完整引用链', async () => {
    await withTempData('provenance', async (dir) => {
      const pkg = createTestPkg(dir);
      await pkg.publishFragment({
        name: 'team.db',
        version: '1.2.0',
        content: { host: 'db.example', port: 5432 },
        refs: [],
      });
      await pkg.publishFragment({
        name: 'team.audit',
        version: '3.4.1',
        content: { sink: 'kafka', topic: 'audit-log' },
        refs: [{ name: 'team.db', spec: '1.2.0', mount: 'db' }],
      });

      const { releaseId } = await pkg.publishPackage({
        appId: 'billing',
        values: { app: 'billing', db: { timeoutMs: 250 } },
        refs: [{ name: 'team.audit', spec: 'latest', mount: 'audit' }],
      });

      const rt = pkg.readPackage('billing');
      assert.equal(rt.releaseId, releaseId);

      // 合并结果结构：应用值 + 挂载的片段子树
      assert.equal(rt.values.app, 'billing');
      assert.equal(rt.values.db.timeoutMs, 250); // 应用自身值
      assert.equal(rt.values.audit.sink, 'kafka');
      assert.equal(rt.values.audit.db.host, 'db.example'); // 第二层引用挂载

      // 应用自身值来源
      const appProv = rt.explain('app');
      assert.equal(appProv.source.kind, 'app');
      assert.equal(appProv.source.name, 'billing');
      assert.equal(appProv.source.version, releaseId);
      assert.equal(appProv.source.location, 'values.app');
      assert.deepEqual(appProv.chain, []);

      // 直接引用片段的值
      const auditProv = rt.explain('audit.sink');
      assert.equal(auditProv.source.kind, 'fragment');
      assert.equal(auditProv.source.name, 'team.audit');
      assert.equal(auditProv.source.version, '3.4.1');
      assert.equal(auditProv.source.location, 'sink');
      assert.deepEqual(auditProv.chain.map((l) => `${l.name}@${l.version}`), ['team.audit@3.4.1']);
      assert.equal(auditProv.chain[0].mount, 'audit');

      // 跨层引用的最深值：链上每一跳版本与挂载点都可解释
      const deepProv = rt.explain('audit.db.host');
      assert.equal(deepProv.source.name, 'team.db');
      assert.equal(deepProv.source.version, '1.2.0');
      assert.equal(deepProv.source.location, 'host');
      assert.deepEqual(
        deepProv.chain.map((l) => [l.name, l.version, l.mount]),
        [
          ['team.audit', '3.4.1', 'audit'],
          ['team.db', '1.2.0', 'db'],
        ],
      );

      // 每个叶子都有来源，且 explainAll 数量与叶子数一致
      const leafPaths = [];
      const walk = (obj, prefix = []) => {
        if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
          leafPaths.push(prefix.join('.'));
          return;
        }
        for (const k of Object.keys(obj)) walk(obj[k], [...prefix, k]);
      };
      walk(rt.values);
      const all = rt.explainAll();
      assert.equal(all.length, leafPaths.length);
      for (const p of leafPaths) assert.ok(rt.explain(p), `路径 ${p} 缺少来源`);

      // 未知路径返回 undefined 而不是抛错
      assert.equal(rt.explain('audit.nope'), undefined);

      // describe 文本包含关键定位信息
      const text = rt.describe('audit.db.host');
      assert.match(text, /team\.db@1\.2\.0/);
      assert.match(text, /host/);
      assert.match(text, /team\.audit@3\.4\.1/);
    });
  });

  test('合并优先级：应用自身值覆盖片段同路径值，来源记录为应用', async () => {
    await withTempData('override', async (dir) => {
      const pkg = createTestPkg(dir);
      await pkg.publishFragment({
        name: 'team.cfg',
        version: '1.0.0',
        content: { timeout: 100, nested: { a: 1, b: 2 } },
      });
      await pkg.publishPackage({
        appId: 'edge',
        values: { cfg: { timeout: 500 } },
        refs: [{ name: 'team.cfg', spec: 'latest', mount: 'cfg' }],
      });
      const rt = pkg.readPackage('edge');
      assert.equal(rt.values.cfg.timeout, 500);
      assert.equal(rt.values.cfg.nested.a, 1);
      assert.equal(rt.explain('cfg.timeout').source.kind, 'app');
      assert.equal(rt.explain('cfg.nested.a').source.name, 'team.cfg');
      assert.equal(rt.explain('cfg.nested.b').source.location, 'nested.b');
    });
  });

  test('显式版本引用钉定指定版本，不随 latest 移动', async () => {
    await withTempData('exact', async (dir) => {
      const pkg = createTestPkg(dir);
      await pkg.publishFragment({ name: 'team.pin', version: '1.0.0', content: { v: 'one' } });
      await pkg.publishFragment({ name: 'team.pin', version: '1.5.0', content: { v: 'five' } });
      await pkg.publishFragment({ name: 'team.pin', version: '2.0.0', content: { v: 'two' } });
      const { release } = await pkg.publishPackage({
        appId: 'pinned',
        values: {},
        refs: [{ name: 'team.pin', spec: '1.5.0', mount: 'p' }],
      });
      assert.equal(release.graph.nodes[0].version, '1.5.0');
      assert.equal(pkg.readPackage('pinned').values.p.v, 'five');
    });
  });

  test('同名同版本片段不可重复发布；非法输入被拒绝', async () => {
    await withTempData('validate', async (dir) => {
      const pkg = createTestPkg(dir);
      await pkg.publishFragment({ name: 'x.y', version: '1.0.0', content: { a: 1 } });
      await assert.rejects(
        pkg.publishFragment({ name: 'x.y', version: '1.0.0', content: { a: 2 } }),
        /不可变/,
      );
      await assert.rejects(pkg.publishFragment({ name: '', version: '1', content: {} }), /appId|name/);
      await assert.rejects(
        pkg.publishFragment({ name: 'x.z', version: '1.0.0', content: [] }),
        /content 必须是/,
      );
      await assert.rejects(
        pkg.publishPackage({ appId: 'a', refs: [{ name: 'missing.frag', spec: 'latest' }] }),
        ChainProblemError,
      );
    });
  });
});
