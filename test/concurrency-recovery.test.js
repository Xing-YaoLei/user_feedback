import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { ConfigPackage, ManualClock, RollbackBlockedError } from '../src/index.js';
import {
  withTempData,
  runCli,
  writeJson,
  createTestPkg,
  buildThreeTierChain,
  T0,
  DAY,
  RETENTION_30D,
} from './helpers.js';

describe('并发、恢复与回收交错', () => {
  test('单实例 20 路并发发布同一应用：写队列串行化，20 个发布全部落盘且指针有效', async () => {
    await withTempData('ip-concurrent', async (dir) => {
      const pkg = new ConfigPackage({ dataDir: dir });
      await pkg.publishFragment({ name: 'c.frag', version: '1.0.0', content: { v: 1 } });

      const tasks = [];
      for (let i = 0; i < 20; i += 1) {
        tasks.push(
          pkg.publishPackage({
            appId: 'ip',
            values: { idx: i },
            refs: [{ name: 'c.frag', spec: 'latest', mount: 'f' }],
          }),
        );
      }
      const results = await Promise.all(tasks);
      assert.equal(results.length, 20);

      const state = JSON.parse(await readFile(path.join(dir, 'state.json'), 'utf8'));
      const releases = Object.values(state.releases).filter((r) => r.appId === 'ip');
      assert.equal(releases.length, 20);
      assert.equal(state.apps.ip.history.filter((h) => h.kind === 'publish').length, 20);
      assert.ok(state.releases[state.apps.ip.currentReleaseId]);

      // 并发读取与发布交错也不抛错，且每个包都能解释全部叶子
      const reads = await Promise.all(
        Array.from({ length: 20 }, () => Promise.resolve(pkg.readPackage('ip'))),
      );
      for (const rt of reads) {
        assert.ok(Number.isInteger(rt.values.idx));
        assert.equal(rt.explain('f.v').source.version, '1.0.0');
      }
      // 磁盘上没有遗留锁
      assert.deepEqual(await readdir(dir).then((entries) => entries.filter((e) => e === '.lock')), []);
    });
  });

  test('8 个 CLI 进程并发发布同一应用：跨进程锁保证读改写不丢更新', async () => {
    await withTempData('mp-concurrent', async (dir) => {
      const pkg = new ConfigPackage({ dataDir: dir });
      await pkg.publishFragment({ name: 'team.base', version: '1.0.0', content: { level: 'base' } });

      const N = 8;
      const draftFiles = [];
      for (let i = 0; i < N; i += 1) {
        const file = path.join(dir, `draft-${i}.json`);
        await writeJson(file, {
          values: { idx: i, marker: `d${i}` },
          refs: [{ name: 'team.base', spec: 'latest', mount: 'base' }],
        });
        draftFiles.push(file);
      }

      const outcomes = await Promise.all(
        draftFiles.map((file) =>
          runCli(['publish', '--data-dir', dir, '--app', 'mp', '--draft', file, '--json']),
        ),
      );
      for (const o of outcomes) {
        assert.equal(o.code, 0, `CLI 并发发布失败: ${o.stderr}`);
      }

      const state = JSON.parse(await readFile(path.join(dir, 'state.json'), 'utf8'));
      const releases = Object.values(state.releases).filter((r) => r.appId === 'mp');
      assert.equal(releases.length, N, '每个并发进程的发布都应保留');
      const idxs = releases.map((r) => r.draft.values.idx).sort((a, b) => a - b);
      assert.deepEqual(idxs, Array.from({ length: N }, (_, i) => i));
      assert.ok(state.releases[state.apps.mp.currentReleaseId]);

      // 并发结束后 CLI 读取正常
      const read = await runCli(['read', '--data-dir', dir, '--app', 'mp', '--path', 'base.level']);
      assert.equal(read.code, 0, read.stderr);
      assert.match(read.stdout, /team\.base@1\.0\.0/);
    });
  }, { timeout: 60000 });

  test('重启恢复：新实例与新进程都能读回数据并完成回退', async () => {
    await withTempData('recovery', async (dir) => {
      const clock = new ManualClock(T0);
      const p1 = createTestPkg(dir, clock);
      await p1.publishFragment({ name: 'r.db', version: '1.0.0', content: { host: 'old-host' } });
      const r1 = await p1.publishPackage({
        appId: 'rec',
        values: { svc: 'rec' },
        refs: [{ name: 'r.db', spec: 'latest', mount: 'db' }],
      });
      clock.advance(DAY);
      await p1.publishFragment({ name: 'r.db', version: '1.1.0', content: { host: 'new-host' } });
      const r2 = await p1.publishPackage({
        appId: 'rec',
        values: { svc: 'rec' },
        refs: [{ name: 'r.db', spec: 'latest', mount: 'db' }],
      });

      // 同目录新建实例（模拟进程重启）
      const p2 = createTestPkg(dir, clock);
      assert.equal(p2.readPackage('rec').values.db.host, 'new-host');
      assert.equal(p2.listReleases('rec').length, 2);
      const rb = await p2.rollback('rec', { releaseId: r1.releaseId });
      assert.equal(rb.runtime.values.db.host, 'old-host');
      assert.equal(p2.readPackage('rec').releaseId, r1.releaseId);

      // 全新 CLI 进程读取
      const out = await runCli(['read', '--data-dir', dir, '--app', 'rec', '--path', 'db.host']);
      assert.equal(out.code, 0, out.stderr);
      assert.match(out.stdout, /old-host/);
      assert.match(out.stdout, /r\.db@1\.0\.0/);

      // 第二个 CLI 进程查看发布列表
      const list = await runCli(['releases', '--data-dir', dir, '--app', 'rec']);
      assert.equal(list.code, 0, list.stderr);
      assert.match(list.stdout, /\* .*rel_/);
      assert.ok(list.stdout.includes(r1.releaseId) && list.stdout.includes(r2.releaseId));
    });
  });

  test('死进程残留锁与临时文件不阻塞后续写入（恢复能力）', async () => {
    await withTempData('stale-lock', async (dir) => {
      // 先造一个已退出的进程 pid 写进锁文件
      const dead = await new Promise((resolve) => {
        const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
        child.on('close', (code) => resolve({ code, pid: child.pid }));
      });
      assert.equal(dead.code, 0);
      await mkdir(path.join(dir, '.lock'), { recursive: true });
      await writeFile(
        path.join(dir, '.lock', 'lock.json'),
        JSON.stringify({ pid: dead.pid, startedAt: Date.now() - 1000 }),
      );
      // 原子写残留临时文件
      await writeFile(path.join(dir, 'state.json.tmp-leftover'), 'not-json');

      const pkg = new ConfigPackage({ dataDir: dir });
      const rec = await pkg.publishFragment({ name: 'lock.f', version: '1.0.0', content: { ok: 1 } });
      assert.equal(rec.name, 'lock.f');
      const pub = await pkg.publishPackage({
        appId: 'lock-app',
        values: {},
        refs: [{ name: 'lock.f', mount: 'l' }],
      });
      assert.ok(pub.releaseId);
      const state = JSON.parse(await readFile(path.join(dir, 'state.json'), 'utf8'));
      assert.ok(state.releases[pub.releaseId]);
    });
  });

  test('资源回收与发布/读取/回退交错：不变量全程成立', async () => {
    await withTempData('interleave', async (dir) => {
      const clock = new ManualClock(T0);
      const pkg = createTestPkg(dir, clock, RETENTION_30D);
      const draft = await buildThreeTierChain(pkg, clock);

      // 步骤 1：发布 r1（旧三层链）
      const r1 = await pkg.publishPackage({ appId: draft.appId, ...draft });
      assert.equal(pkg.readPackage('checkout').values.edge.mw.store.dsn, 'postgres://storage-old:5432/app');

      // 步骤 2：交错读取若干次 + 推进时钟 + 更新最深片段 + 发布 r2
      for (let i = 0; i < 5; i += 1) {
        const rt = pkg.readPackage('checkout');
        assert.equal(rt.explain('edge.mw.store.dsn').source.version, '1.0.0');
      }
      clock.advance(DAY * 2);
      await pkg.publishFragment({
        name: 'team.storage',
        version: '1.2.0',
        content: { dsn: 'postgres://storage-v12:5432/app', pool: 12 },
      });
      const r2 = await pkg.publishPackage({ appId: draft.appId, ...draft });
      assert.equal(pkg.readPackage('checkout').values.edge.mw.store.dsn, 'postgres://storage-v12:5432/app');

      // 步骤 3：一次成功回退到 r1（旧版本仍在保留期内）
      const rb1 = await pkg.rollback('checkout', { releaseId: r1.releaseId });
      assert.equal(rb1.runtime.explain('edge.mw.store.dsn').source.version, '1.0.0');

      // 步骤 4：再前进到回收边界，回收后尝试回退 r1（当前是 r2）——
      // r1/r2 钉定的 edge@1.0.0、middleware@1.0.0、storage@1.0.0 均到期；
      // storage@1.2.0 发布于 T0+2d，在 T0+31d 时年龄 29 天，仍保留。
      await pkg.rollback('checkout', { releaseId: r2.releaseId });
      clock.set(T0 + RETENTION_30D + DAY); // T0+31d
      const recycled = await pkg.recycleExpired();
      assert.deepEqual(
        recycled.recycled.map((r) => `${r.name}@${r.version}`).sort(),
        ['team.edge@1.0.0', 'team.middleware@1.0.0', 'team.storage@1.0.0'],
      );

      // 回收后钉定旧链的当前发布 r2 也无法组装（链路断裂）
      const currentId = pkg.state.apps.checkout.currentReleaseId;
      assert.equal(currentId, r2.releaseId);
      assert.throws(() => pkg.readPackage('checkout'), /引用链校验未通过|片段/);
      await assert.rejects(pkg.rollback('checkout', { releaseId: r1.releaseId }), RollbackBlockedError);
      // 被阻止的回退不移动指针
      assert.equal(pkg.state.apps.checkout.currentReleaseId, r2.releaseId);

      // 步骤 5：发布一个全新的片段链与新应用，系统在回收后仍可正常服务
      clock.set(T0 + RETENTION_30D + DAY * 2);
      await pkg.publishFragment({ name: 'fresh.core', version: '3.0.0', content: { alive: true } });
      const r3 = await pkg.publishPackage({
        appId: 'fresh-app',
        values: { ok: true },
        refs: [{ name: 'fresh.core', spec: 'latest', mount: 'core' }],
      });
      assert.equal(pkg.readPackage('fresh-app').values.core.alive, true);
      const rb3 = await pkg.rollback('fresh-app', { releaseId: r3.releaseId });
      assert.equal(rb3.ok, true);

      // 状态文件始终是合法 JSON
      JSON.parse(await readFile(path.join(dir, 'state.json'), 'utf8'));
    });
  });
});
