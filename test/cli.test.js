import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { runCli, withTempData, writeJson } from './helpers.js';

describe('CLI 端到端', () => {
  test('fragment put → publish → read --path → 更新片段 → 再次发布 → rollback 全链路', async () => {
    await withTempData('cli-e2e', async (dir) => {
      const frag1 = path.join(dir, 'frag-v1.json');
      await writeJson(frag1, {
        name: 'cli.db',
        version: '1.0.0',
        content: { host: 'cli-old', port: 5432 },
        refs: [],
      });
      let r = await runCli(['fragment', 'put', '--data-dir', dir, '--file', frag1]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /cli\.db@1\.0\.0/);

      const draft = path.join(dir, 'draft.json');
      await writeJson(draft, {
        values: { app: 'cli-app' },
        refs: [{ name: 'cli.db', spec: 'latest', mount: 'db' }],
      });
      r = await runCli(['publish', '--data-dir', dir, '--app', 'cliapp', '--draft', draft, '--json']);
      assert.equal(r.code, 0, r.stderr);
      const pub1 = JSON.parse(r.stdout);
      assert.ok(pub1.releaseId);
      assert.deepEqual(pub1.pins, [{ occurrence: 'n0', name: 'cli.db', version: '1.0.0' }]);

      r = await runCli(['read', '--data-dir', dir, '--app', 'cliapp', '--path', 'db.host']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /cli-old/);
      assert.match(r.stdout, /cli\.db@1\.0\.0/);
      assert.match(r.stdout, /源内位置 host/);

      // 全量 read --json 包含 provenance
      r = await runCli(['read', '--data-dir', dir, '--app', 'cliapp', '--json']);
      assert.equal(r.code, 0, r.stderr);
      const full = JSON.parse(r.stdout);
      assert.equal(full.values.db.host, 'cli-old');
      assert.ok(full.provenance.some((p) => p.path === 'db.port' && p.source.version === '1.0.0'));

      // 发布片段新版本并发布 r2
      const frag2 = path.join(dir, 'frag-v2.json');
      await writeJson(frag2, { name: 'cli.db', version: '2.0.0', content: { host: 'cli-new', port: 6432 } });
      r = await runCli(['fragment', 'put', '--data-dir', dir, '--file', frag2]);
      assert.equal(r.code, 0, r.stderr);
      r = await runCli(['publish', '--data-dir', dir, '--app', 'cliapp', '--draft', draft]);
      assert.equal(r.code, 0, r.stderr);
      r = await runCli(['read', '--data-dir', dir, '--app', 'cliapp', '--path', 'db.host']);
      assert.match(r.stdout, /cli-new/);
      assert.match(r.stdout, /cli\.db@2\.0\.0/);

      // 发布列表包含两个发布，当前带 *
      r = await runCli(['releases', '--data-dir', dir, '--app', 'cliapp']);
      assert.equal(r.code, 0, r.stderr);
      const lines = r.stdout.trim().split('\n');
      assert.equal(lines.length, 2);
      assert.match(lines[1], /^\* /); // 最新为当前

      // 回退到第一个发布：CLI 输出旧值与旧版本来源
      r = await runCli(['rollback', '--data-dir', dir, '--app', 'cliapp', '--release', pub1.releaseId]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /回退成功/);
      assert.match(r.stdout, /cli-old/);
      r = await runCli(['read', '--data-dir', dir, '--app', 'cliapp', '--path', 'db.host']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /cli-old/);
      assert.match(r.stdout, /cli\.db@1\.0\.0/);
    });
  });

  test('CLI 回退被回收链路阻止：退出码 2，stderr 打印具体链路且当前发布保留', async () => {
    await withTempData('cli-blocked', async (dir) => {
      const frag = path.join(dir, 'deep-frag.json');
      await writeJson(frag, {
        name: 'cli.deep',
        version: '1.0.0',
        content: { dsn: 'old-dsn' },
        refs: [{ name: 'cli.leaf', spec: '1.0.0', mount: 'leaf' }],
      });
      await writeJson(path.join(dir, 'leaf.json'), {
        name: 'cli.leaf',
        version: '1.0.0',
        content: { token: 'leaf-token' },
      });
      let r = await runCli(['fragment', 'put', '--data-dir', dir, '--file', path.join(dir, 'leaf.json')]);
      assert.equal(r.code, 0, r.stderr);
      r = await runCli(['fragment', 'put', '--data-dir', dir, '--file', frag]);
      assert.equal(r.code, 0, r.stderr);

      const draft = path.join(dir, 'draft.json');
      await writeJson(draft, {
        values: {},
        refs: [{ name: 'cli.deep', spec: 'latest', mount: 'deep' }],
      });
      r = await runCli(['publish', '--data-dir', dir, '--app', 'blockapp', '--draft', draft, '--json']);
      assert.equal(r.code, 0, r.stderr);
      const pub = JSON.parse(r.stdout);

      // 保留期 0 + 未来时间：回收全部版本
      r = await runCli(['recycle', '--data-dir', dir, '--retention-ms', '0', '--now', '4000000000000']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /回收 2 个版本/);

      // 回退（目标即当前发布，但其链已断）→ 退出码 2 + 链路
      r = await runCli(['rollback', '--data-dir', dir, '--app', 'blockapp', '--release', pub.releaseId]);
      assert.equal(r.code, 2);
      assert.match(r.stderr, /被阻止/);
      assert.match(r.stderr, /回退应用「blockapp」/);
      assert.match(r.stderr, /cli\.deep@1\.0\.0/);
      assert.match(r.stderr, /cli\.leaf@1\.0\.0/);
      assert.match(r.stderr, /保留期被回收/);
      assert.match(r.stderr, /app:blockapp → cli\.deep@1\.0\.0 → cli\.leaf@1\.0\.0/);

      // inspect 同样以非零退出报告
      r = await runCli(['inspect', '--data-dir', dir, '--release', pub.releaseId]);
      assert.equal(r.code, 2);
      assert.match(r.stdout, /阻断问题/);
    });
  });

  test('help 退出码 0 且包含关键命令说明', async () => {
    const r = await runCli(['help']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /publish/);
    assert.match(r.stdout, /rollback/);
    assert.match(r.stdout, /recycle/);
  });
});
