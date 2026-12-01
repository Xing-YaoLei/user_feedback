import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigPackage, ManualClock, RollbackBlockedError } from '../src/index.js';
import { withTempData, createTestPkg, buildThreeTierChain, T0, DAY } from './helpers.js';

describe('回退：引用曾发布的确切内容', () => {
  test('共用片段单独更新后，回退仍得到此前实际读取的全部值（直接引用层）', async () => {
    await withTempData('rb-direct', async (dir) => {
      const clock = new ManualClock(T0);
      const pkg = createTestPkg(dir, clock);

      await pkg.publishFragment({
        name: 'team.shared',
        version: '1.0.0',
        content: { host: 'shared-v1.example', port: 8080, flags: { a: true, b: false } },
      });

      // 第一次发布：草稿引用 latest → 钉到 shared@1.0.0
      const r1 = await pkg.publishPackage({
        appId: 'web',
        values: { app: 'web', replicas: 2 },
        refs: [{ name: 'team.shared', spec: 'latest', mount: 'shared' }],
      });
      const readAtPublish = pkg.readPackage('web');
      const snapshotValues = structuredClone(readAtPublish.values);
      const snapshotProv = readAtPublish.explainAll();
      assert.equal(readAtPublish.values.shared.host, 'shared-v1.example');
      assert.equal(readAtPublish.explain('shared.host').source.version, '1.0.0');

      // 团队后来单独更新共用片段：发布新版本（旧版本仍在仓库）
      clock.advance(DAY);
      await pkg.publishFragment({
        name: 'team.shared',
        version: '2.0.0',
        content: { host: 'shared-v2.example', port: 9090, flags: { a: true, b: true } },
      });

      // 应用发布第二次组合 → 当前读到新值
      const r2 = await pkg.publishPackage({
        appId: 'web',
        values: { app: 'web', replicas: 2 },
        refs: [{ name: 'team.shared', spec: 'latest', mount: 'shared' }],
      });
      const current = pkg.readPackage('web');
      assert.equal(current.releaseId, r2.releaseId);
      assert.equal(current.values.shared.host, 'shared-v2.example');
      assert.equal(current.explain('shared.host').source.version, '2.0.0');

      // 回退到 r1：必须得到发布 r1 时实际读取的所有值，来源仍指 1.0.0
      const rb = await pkg.rollback('web', { releaseId: r1.releaseId });
      assert.equal(rb.ok, true);
      assert.equal(rb.fromReleaseId, r2.releaseId);
      assert.equal(rb.releaseId, r1.releaseId);

      const after = pkg.readPackage('web');
      assert.equal(after.releaseId, r1.releaseId);
      assert.deepEqual(after.values, snapshotValues);
      assert.equal(after.values.shared.host, 'shared-v1.example');
      assert.equal(after.values.shared.port, 8080);
      assert.deepEqual(after.values.shared.flags, { a: true, b: false });

      // 逐值来源与发布当时一致（版本与源内位置）
      for (const prov of snapshotProv) {
        const now = after.explain(prov.path);
        assert.ok(now, `回退后缺少来源 ${prov.path}`);
        assert.equal(now.source.name, prov.source.name);
        assert.equal(now.source.version, prov.source.version);
        assert.equal(now.source.location, prov.source.location);
      }
      assert.equal(after.explain('shared.host').source.version, '1.0.0');

      // 历史记录留下回退事件，当前指针确实切换
      const app = pkg.state.apps.web;
      assert.equal(app.currentReleaseId, r1.releaseId);
      assert.equal(app.history.at(-1).kind, 'rollback');
      assert.equal(app.history.at(-1).toReleaseId, r1.releaseId);

      // 默认回退（steps=1）从 r2 视角也能回到 r1（先把指针切到 r2 再测）
      await pkg.rollback('web', { releaseId: r2.releaseId });
      const rbDefault = await pkg.rollback('web');
      assert.equal(rbDefault.releaseId, r1.releaseId);
    });
  });

  test('三层引用：最深层后来更新，回退结果仍指向原版确认过的最深片段', async () => {
    await withTempData('rb-three', async (dir) => {
      const clock = new ManualClock(T0);
      const pkg = createTestPkg(dir, clock);
      const draft = await buildThreeTierChain(pkg, clock);

      // 第一次发布：整条三层链全部钉到 1.0.0
      const r1 = await pkg.publishPackage({ appId: draft.appId, ...draft });
      const rt1 = pkg.readPackage('checkout');
      const deepPath = 'edge.mw.store.dsn';
      assert.equal(rt1.values[deepPath.split('.')[0]]?.mw?.store?.dsn, 'postgres://storage-old:5432/app');
      const deepProv1 = rt1.explain(deepPath);
      assert.equal(deepProv1.source.name, 'team.storage');
      assert.equal(deepProv1.source.version, '1.0.0');
      assert.equal(deepProv1.source.location, 'dsn');
      assert.deepEqual(
        deepProv1.chain.map((l) => `${l.name}@${l.version}`),
        ['team.edge@1.0.0', 'team.middleware@1.0.0', 'team.storage@1.0.0'],
      );
      const frozenR1 = structuredClone(r1.release.frozen.values);

      // 后来只更新最深一层 team.storage → 1.1.0（中间层与第一层不动）
      clock.advance(DAY);
      await pkg.publishFragment({
        name: 'team.storage',
        version: '1.1.0',
        content: { dsn: 'postgres://storage-NEW:5432/app', pool: 16, ssl: true },
        refs: [],
      });

      // 第二次发布：latest 链重新解析，最深层钉到 1.1.0
      const r2 = await pkg.publishPackage({ appId: draft.appId, ...draft });
      const rt2 = pkg.readPackage('checkout');
      assert.equal(rt2.explain(deepPath).source.version, '1.1.0');
      assert.equal(rt2.values.edge.mw.store.dsn, 'postgres://storage-NEW:5432/app');
      // 未更新的上层值保持
      assert.equal(rt2.values.edge.region, 'cn-east');
      assert.equal(rt2.values.edge.mw.retries, 3);

      // 回退到 r1
      const rb = await pkg.rollback('checkout', { releaseId: r1.releaseId });
      assert.equal(rb.ok, true);
      const after = pkg.readPackage('checkout');

      // 回退得到 r1 实际读取的全部值
      assert.deepEqual(after.values, frozenR1);
      assert.equal(after.values.edge.mw.store.dsn, 'postgres://storage-old:5432/app');
      assert.equal(after.values.edge.mw.store.pool, 8);
      assert.equal(after.values.edge.mw.store.ssl, false);

      // 关键断言：回退结果的来源指向原版确认过的 team.storage@1.0.0，而非最新 1.1.0
      const deepAfter = after.explain(deepPath);
      assert.equal(deepAfter.source.name, 'team.storage');
      assert.equal(deepAfter.source.version, '1.0.0');
      assert.deepEqual(
        deepAfter.chain.map((l) => l.version),
        ['1.0.0', '1.0.0', '1.0.0'],
        '三层引用的每一跳都必须是 r1 发布时钉定的版本',
      );
      // 回退返回的 runtime 与再次读取一致
      assert.equal(rb.runtime.explain(deepPath).source.version, '1.0.0');

      // r1 发布记录本身的钉定从未被改写
      const storedR1 = pkg.store.getRelease(r1.releaseId);
      assert.deepEqual(
        storedR1.pins.map((p) => `${p.name}@${p.version}`).sort(),
        ['team.edge@1.0.0', 'team.middleware@1.0.0', 'team.storage@1.0.0'],
      );
    });
  });

  test('回退目标不存在或只有一个发布时给出明确错误且不动指针', async () => {
    await withTempData('rb-errors', async (dir) => {
      const pkg = createTestPkg(dir);
      await pkg.publishFragment({ name: 'a.f', version: '1.0.0', content: { x: 1 } });
      const r1 = await pkg.publishPackage({ appId: 'only', values: {}, refs: [{ name: 'a.f', mount: 'a' }] });

      await assert.rejects(pkg.rollback('only', { releaseId: 'rel_does_not_exist' }), /不存在/);
      await assert.rejects(pkg.rollback('ghost'), /不存在/);
      await assert.rejects(pkg.rollback('only'), /没有可回退的更早发布/);
      assert.equal(pkg.state.apps.only.currentReleaseId, r1.releaseId);
    });
  });

  test('preflightRollback 在健康链上返回 ok', async () => {
    await withTempData('preflight', async (dir) => {
      const pkg = createTestPkg(dir);
      await pkg.publishFragment({ name: 'p.f', version: '1.0.0', content: { ok: true } });
      const r1 = await pkg.publishPackage({ appId: 'pf', values: {}, refs: [{ name: 'p.f', mount: 'p' }] });
      await pkg.publishFragment({ name: 'p.f', version: '2.0.0', content: { ok: false } });
      const r2 = await pkg.publishPackage({ appId: 'pf', values: {}, refs: [{ name: 'p.f', mount: 'p' }] });
      const report = pkg.preflightRollback('pf', { releaseId: r1.releaseId });
      assert.equal(report.ok, true);
      assert.deepEqual(report.blockers, []);
      assert.equal(report.currentReleaseId, r2.releaseId);
      // preflight 不改变指针
      assert.equal(pkg.state.apps.pf.currentReleaseId, r2.releaseId);
    });
  });

  test('RollbackBlockedError 携带结构化 blockers 与具体链路（类型可识别）', async () => {
    await withTempData('rb-type', async (dir) => {
      const pkg = createTestPkg(dir, new ManualClock(T0), 0); // 保留期 0：立即过期
      await pkg.publishFragment({ name: 'b.f', version: '1.0.0', content: { v: 'old' } });
      const r1 = await pkg.publishPackage({ appId: 'bt', values: {}, refs: [{ name: 'b.f', mount: 'b' }] });
      await pkg.recycleExpired({ now: T0 + 1 });
      await assert.rejects(
        pkg.rollback('bt', { releaseId: r1.releaseId }),
        (err) => {
          assert.ok(err instanceof RollbackBlockedError);
          assert.equal(err.blockers[0].code, 'recycled-fragment');
          assert.match(err.message, /具体链路/);
          return true;
        },
      );
    });
  });
});
