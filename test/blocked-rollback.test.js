import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  ConfigPackage,
  ManualClock,
  ChainProblemError,
  RollbackBlockedError,
} from '../src/index.js';
import { withTempData, createTestPkg, buildThreeTierChain, T0, DAY, RETENTION_30D } from './helpers.js';

/** 通过底层存储适配器注入一条外部/历史发布记录（用于覆盖回退期环检测分支） */
async function seedRelease(pkg, release) {
  await pkg.store.mutate((state) => {
    state.releases[release.id] = release;
  });
}

describe('引用环与保留期回收：列出具体链路，跳过回退并保留当前发布', () => {
  test('发布期发现引用环：拒绝发布并列出完整环链路，当前发布不变', async () => {
    await withTempData('cycle-publish', async (dir) => {
      const pkg = createTestPkg(dir);
      // a@1 → b@1 → a@1 构成环
      await pkg.publishFragment({
        name: 'cycle.a',
        version: '1.0.0',
        content: { name: 'a' },
        refs: [{ name: 'cycle.b', spec: '1.0.0', mount: 'b' }],
      });
      await pkg.publishFragment({
        name: 'cycle.b',
        version: '1.0.0',
        content: { name: 'b' },
        refs: [{ name: 'cycle.a', spec: '1.0.0', mount: 'a' }],
      });

      const beforeReleases = Object.keys(pkg.state.releases).length;
      await assert.rejects(
        pkg.publishPackage({
          appId: 'cyc-app',
          values: {},
          refs: [{ name: 'cycle.a', spec: 'latest', mount: 'a' }],
        }),
        (err) => {
          assert.ok(err instanceof ChainProblemError);
          const cycle = err.problems.find((p) => p.code === 'cycle');
          assert.ok(cycle, '应包含 cycle 问题');
          const text = cycle.chainText;
          assert.match(text, /app:cyc-app/);
          assert.match(text, /cycle\.a@1\.0\.0/);
          assert.match(text, /cycle\.b@1\.0\.0/);
          // 环必须闭合到重复的 a
          const labels = cycle.chain;
          assert.equal(labels[0], 'app:cyc-app');
          assert.equal(labels[1], 'cycle.a@1.0.0');
          assert.equal(labels[2], 'cycle.b@1.0.0');
          assert.equal(labels[3], 'cycle.a@1.0.0');
          assert.match(err.message, /引用环/);
          return true;
        },
      );

      // 没有任何发布/应用指针被写入
      assert.equal(Object.keys(pkg.state.releases).length, beforeReleases);
      assert.equal(pkg.state.apps['cyc-app'], undefined);
    });
  });

  test('回退期遇到钉定图中的引用环（适配器注入）：列出环链路、跳过回退、当前发布仍可读', async () => {
    await withTempData('cycle-rollback', async (dir) => {
      const pkg = createTestPkg(dir);
      // 先正常发布一个健康版本作为“当前发布”
      await pkg.publishFragment({ name: 'ok.frag', version: '1.0.0', content: { healthy: true } });
      const good = await pkg.publishPackage({
        appId: 'cyc-rb',
        values: { current: 'good' },
        refs: [{ name: 'ok.frag', spec: 'latest', mount: 'ok' }],
      });
      const currentId = pkg.state.apps['cyc-rb'].currentReleaseId;
      assert.equal(currentId, good.releaseId);

      // 注入一条钉定图含环的历史发布（模拟外部导入/旧数据适配器情形）
      const cyclicRelease = {
        id: 'rel-cyclic',
        seq: 9001,
        appId: 'cyc-rb',
        createdAt: T0 + 5000,
        note: 'adapter-seeded-cycle',
        draft: { values: {}, refs: [{ name: 'cycle.a', spec: '1.0.0' }] },
        graph: {
          schema: 1,
          root: { id: 'root', kind: 'app', label: 'app:cyc-rb', refCount: 1 },
          nodes: [
            { id: 'n0', kind: 'fragment', name: 'cycle.a', version: '1.0.0', label: 'cycle.a@1.0.0', contentHash: 'h-a', refs: [{ name: 'cycle.b', spec: '1.0.0' }] },
            { id: 'n1', kind: 'fragment', name: 'cycle.b', version: '1.0.0', label: 'cycle.b@1.0.0', contentHash: 'h-b', refs: [{ name: 'cycle.a', spec: '1.0.0' }] },
          ],
          edges: [
            { id: 'e0', from: 'root', to: 'n0', ref: { name: 'cycle.a', spec: '1.0.0' } },
            { id: 'e1', from: 'n0', to: 'n1', ref: { name: 'cycle.b', spec: '1.0.0' } },
            { id: 'e2', from: 'n1', to: 'n0', ref: { name: 'cycle.a', spec: '1.0.0' } },
          ],
        },
        pins: [
          { occurrence: 'n0', name: 'cycle.a', version: '1.0.0' },
          { occurrence: 'n1', name: 'cycle.b', version: '1.0.0' },
        ],
        frozen: { values: {}, provenance: [] },
      };
      await seedRelease(pkg, cyclicRelease);

      // preflight 先报告环（阻断项按遍历顺序收集，环可能与缺失项同时存在）
      const pre = pkg.preflightRollback('cyc-rb', { releaseId: 'rel-cyclic' });
      assert.equal(pre.ok, false);
      const preCycle = pre.blockers.find((b) => b.code === 'cycle');
      assert.ok(preCycle, '前检应包含 cycle 阻断项');
      assert.match(preCycle.chainText, /cycle\.a@1\.0\.0 → cycle\.b@1\.0\.0 → cycle\.a@1\.0\.0/);
      assert.equal(pkg.state.apps['cyc-rb'].currentReleaseId, currentId);

      // 执行回退被阻止
      await assert.rejects(
        pkg.rollback('cyc-rb', { releaseId: 'rel-cyclic' }),
        (err) => {
          assert.ok(err instanceof RollbackBlockedError);
          assert.equal(err.currentReleaseId, currentId);
          const cycle = err.blockers.find((b) => b.code === 'cycle');
          assert.ok(cycle);
          assert.deepEqual(cycle.chain.slice(1), ['cycle.a@1.0.0', 'cycle.b@1.0.0', 'cycle.a@1.0.0']);
          assert.match(err.message, /跳过回退/);
          return true;
        },
      );

      // 当前发布指针未移动，当前包仍正常读取
      assert.equal(pkg.state.apps['cyc-rb'].currentReleaseId, currentId);
      const rt = pkg.readPackage('cyc-rb');
      assert.equal(rt.releaseId, good.releaseId);
      assert.equal(rt.values.current, 'good');
      assert.equal(rt.values.ok.healthy, true);
      // 没有写入 rollback 历史
      assert.ok(!pkg.state.apps['cyc-rb'].history.some((h) => h.kind === 'rollback'));
    });
  });

  test('三层链中旧版本过保留期被回收：回退被阻止并列出完整链路，当前新发布保留可读', async () => {
    await withTempData('recycle-three', async (dir) => {
    // 时间线：T0 发布三层 v1.0.0 并发布 r1；T0+1d 三层各自发布 1.1.0 并发布 r2
    // （r2 整条链钉 1.1.0）；T0+30d 边界时，createdAt=T0 的 v1.0.0 年龄恰好 30d 到期，
    // createdAt=T0+1d 的 v1.1.0 年龄 29d 仍在保留期内。
    const clock = new ManualClock(T0);
    const pkg = createTestPkg(dir, clock, RETENTION_30D);
    const draft = await buildThreeTierChain(pkg, clock);

    const r1 = await pkg.publishPackage({ appId: draft.appId, ...draft });
    assert.equal(
      pkg.readPackage('checkout').explain('edge.mw.store.dsn').source.version,
      '1.0.0',
    );

    clock.advance(DAY);
    await pkg.publishFragment({
      name: 'team.edge',
      version: '1.1.0',
      content: { gateway: { timeoutMs: 9000 }, region: 'cn-north' },
      refs: [{ name: 'team.middleware', spec: 'latest', mount: 'mw' }],
    });
    await pkg.publishFragment({
      name: 'team.middleware',
      version: '1.1.0',
      content: { retries: 5, circuitBreaker: false },
      refs: [{ name: 'team.storage', spec: 'latest', mount: 'store' }],
    });
    await pkg.publishFragment({
      name: 'team.storage',
      version: '1.1.0',
      content: { dsn: 'postgres://storage-NEW:5432/app', pool: 16, ssl: true },
      refs: [],
    });
    const r2 = await pkg.publishPackage({ appId: draft.appId, ...draft });
    assert.deepEqual(
      r2.release.pins.map((p) => p.version).sort(),
      ['1.1.0', '1.1.0', '1.1.0'],
    );
    assert.equal(pkg.readPackage('checkout').values.edge.mw.store.dsn, 'postgres://storage-NEW:5432/app');
    assert.equal(pkg.readPackage('checkout').values.edge.region, 'cn-north');

    // 推进到保留期边界并执行回收
    clock.set(T0 + RETENTION_30D);
    const result = await pkg.recycleExpired();
    const recycledNames = result.recycled.map((r) => `${r.name}@${r.version}`).sort();
    assert.deepEqual(recycledNames, [
      'team.edge@1.0.0',
      'team.middleware@1.0.0',
      'team.storage@1.0.0',
    ]);
    // 新版三层均未被回收
    for (const name of ['team.edge', 'team.middleware', 'team.storage']) {
      assert.ok(pkg.getFragment(name, '1.1.0'), `${name}@1.1.0 应保留`);
      assert.equal(pkg.getFragment(name, '1.0.0'), null);
      assert.ok(pkg.store.findTombstone(name, '1.0.0'));
    }

      // 预演模式不删除
      const dry = await pkg.recycleExpired({ dryRun: true });
      assert.ok(dry.dryRun);
      assert.ok(pkg.store.findTombstone('team.storage', '1.0.0') !== null);

      // 回退 r1 被阻止：阻断项给出每条断链的具体链路
      const pre = pkg.preflightRollback('checkout', { releaseId: r1.releaseId });
      assert.equal(pre.ok, false);
      const recycledBlockers = pre.blockers.filter((b) => b.code === 'recycled-fragment');
      assert.ok(recycledBlockers.length >= 1);
      const deepest = recycledBlockers.find((b) => b.name === 'team.storage' && b.version === '1.0.0');
      assert.ok(deepest, '应定位到最深层被回收的 team.storage@1.0.0');
      assert.deepEqual(deepest.chain, [
        'app:checkout',
        'team.edge@1.0.0',
        'team.middleware@1.0.0',
        'team.storage@1.0.0',
      ]);
      assert.match(deepest.chainText, /team\.edge@1\.0\.0 → team\.middleware@1\.0\.0 → team\.storage@1\.0\.0/);

      // 执行回退：抛错且当前发布仍是 r2
      await assert.rejects(
        pkg.rollback('checkout', { releaseId: r1.releaseId }),
        (err) => {
          assert.ok(err instanceof RollbackBlockedError);
          assert.equal(err.currentReleaseId, r2.releaseId);
          const text = err.message;
          assert.match(text, /team\.storage@1\.0\.0/);
          assert.match(text, /保留期被回收/);
          assert.match(text, /跳过回退/);
          return true;
        },
      );
      assert.equal(pkg.state.apps.checkout.currentReleaseId, r2.releaseId);

      // 当前发布 r2 的钉定版本仍在，运行时包照常读取（保留当前发布的实际意义）
      const current = pkg.readPackage('checkout');
      assert.equal(current.releaseId, r2.releaseId);
      assert.equal(current.values.edge.mw.store.dsn, 'postgres://storage-NEW:5432/app');
      assert.equal(current.explain('edge.mw.store.dsn').source.version, '1.1.0');

      // inspect 同样报告不可回退
      const report = pkg.inspectRelease(r1.releaseId);
      assert.equal(report.ok, false);
      assert.ok(report.blockers.some((b) => b.code === 'recycled-fragment'));
    });
  });

  test('钉定版本从未发布过（缺失）时列出具体链路并阻止回退', async () => {
    await withTempData('missing-chain', async (dir) => {
      const pkg = createTestPkg(dir);
      await pkg.publishFragment({ name: 'ok.one', version: '1.0.0', content: { a: 1 } });
      const good = await pkg.publishPackage({ appId: 'miss', values: {}, refs: [{ name: 'ok.one', mount: 'ok' }] });

      await seedRelease(pkg, {
        id: 'rel-missing',
        seq: 9002,
        appId: 'miss',
        createdAt: T0,
        draft: { values: {}, refs: [{ name: 'ghost.layer1', spec: '1.0.0' }] },
        graph: {
          schema: 1,
          root: { id: 'root', kind: 'app', label: 'app:miss', refCount: 1 },
          nodes: [
            { id: 'n0', kind: 'fragment', name: 'ghost.layer1', version: '1.0.0', label: 'ghost.layer1@1.0.0', contentHash: 'x', refs: [{ name: 'ghost.layer2', spec: '2.0.0' }] },
            { id: 'n1', kind: 'fragment', name: 'ghost.layer2', version: '2.0.0', label: 'ghost.layer2@2.0.0', contentHash: 'y', refs: [] },
          ],
          edges: [
            { id: 'e0', from: 'root', to: 'n0', ref: { name: 'ghost.layer1', spec: '1.0.0', mount: 'l1' } },
            { id: 'e1', from: 'n0', to: 'n1', ref: { name: 'ghost.layer2', spec: '2.0.0', mount: 'l2' } },
          ],
        },
        pins: [
          { occurrence: 'n0', name: 'ghost.layer1', version: '1.0.0' },
          { occurrence: 'n1', name: 'ghost.layer2', version: '2.0.0' },
        ],
        frozen: { values: {}, provenance: [] },
      });

      await assert.rejects(
        pkg.rollback('miss', { releaseId: 'rel-missing' }),
        (err) => {
          assert.ok(err instanceof RollbackBlockedError);
          const missing = err.blockers.find((b) => b.code === 'missing-fragment');
          assert.ok(missing);
          assert.deepEqual(missing.chain, ['app:miss', 'ghost.layer1@1.0.0']);
          return true;
        },
      );
      assert.equal(pkg.state.apps.miss.currentReleaseId, good.releaseId);
      assert.equal(pkg.readPackage('miss').releaseId, good.releaseId);
    });
  });

  test('手动回收单个钉定版本同样触发链路拦截', async () => {
    await withTempData('manual-recycle', async (dir) => {
      const pkg = createTestPkg(dir);
      await pkg.publishFragment({ name: 'm.f', version: '1.0.0', content: { v: 'x' } });
      const r1 = await pkg.publishPackage({ appId: 'mf', values: {}, refs: [{ name: 'm.f', mount: 'm' }] });
      const res = await pkg.recycleFragmentVersion('m.f', '1.0.0');
      assert.equal(res.recycled, true);
      await assert.rejects(pkg.rollback('mf', { releaseId: r1.releaseId }), RollbackBlockedError);
      assert.equal(pkg.state.apps.mf.currentReleaseId, r1.releaseId);
    });
  });
});
