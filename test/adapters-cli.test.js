import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assemble,
  createAssembler,
  loadManifest,
  loadComponentsFromDirectory,
  MemoryRegistry,
} from '../src/index.js';
import {
  workspaceRoot,
  examplePath,
  fixturePath,
  binPath,
  tmpDir,
} from './helpers.js';

test('文件适配器：从 examples/components 目录加载全部组件并完成题面组装', () => {
  const registry = loadComponentsFromDirectory(examplePath('components'));
  assert.equal(registry.size(), 4);
  // 夹具 JSON 内显式声明了相对于工作区根的 location，诊断信息可移植
  assert.equal(registry.get('team/api-client', '1.4.0').location,
    'examples/components/team-api-client-1.4.0.json');
  assert.equal(registry.get('infra/config-db', '2.1.0').private.timeout, 8000);

  const root = loadManifest(examplePath('app.json'));
  const result = assemble(root, registry);
  assert.equal(result.values.apiClient.timeout, 5000);
  assert.equal(result.values.dbPool.idleTimeout, 8000);
  assert.equal(result.values.summary.apiTimeout, 5000);
  assert.equal(result.values.summary.dbIdleTimeout, 8000);
  assert.match(result.values.summary.greeting, /apiTimeout=5000/);
  assert.match(result.values.summary.greeting, /dbIdleTimeout=8000/);
});

test('目录适配器覆盖：在工作区内 test/tmp 写入临时组件数据并组装（结束后清理）', (t) => {
  const dir = join(tmpDir, 'dir-registry-case');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(join(dir, 'a.json'), JSON.stringify({
    name: 'tmp/a', version: '1.0.0',
    location: 'test/tmp/dir-registry-case/a.json',
    private: { timeout: 111 },
    public: { client: { timeout: { $ref: 'timeout' } } },
  }), 'utf8');
  writeFileSync(join(dir, 'b.json'), JSON.stringify({
    name: 'tmp/b', version: '2.0.0',
    location: 'test/tmp/dir-registry-case/b.json',
    private: { timeout: 222 },
    public: { pool: { idle: { $ref: 'timeout' } } },
  }), 'utf8');

  const registry = loadComponentsFromDirectory(dir);
  assert.equal(registry.size(), 2);

  const root = {
    name: 'tmp/root', version: '1.0.0',
    dependencies: { a: 'tmp/a@1.0.0', b: 'tmp/b@2.0.0' },
    public: {
      aTimeout: { $ref: 'a.client.timeout' },
      bTimeout: { $ref: 'b.pool.idle' },
    },
  };
  const result = assemble(root, registry);
  assert.equal(result.values.aTimeout, 111);
  assert.equal(result.values.bTimeout, 222);
  assert.ok(existsSync(dir)); // 断言期间数据确实落在工作区内
});

test('内存注册表可直接传入 createAssembler 并复用同一实例多次组装', () => {
  const registry = new MemoryRegistry([
    { name: 'svc/x', version: '1.0.0', public: { value: 1 } },
  ]);
  const assembler = createAssembler({ registry });
  const r1 = assembler.assemble({ name: 'svc/x', version: '1.0.0' });
  const r2 = assembler.assemble({ name: 'svc/x', version: '1.0.0' });
  assert.equal(r1.values.value, 1);
  assert.equal(r2.values.value, 1);
});

function runCli(args) {
  return spawnSync(process.execPath, [binPath, ...args], {
    cwd: workspaceRoot,
    encoding: 'utf8',
    timeout: 30000,
  });
}

test('CLI assemble 成功：退出码 0，stdout 为含 timeout 证据的 JSON', () => {
  const run = runCli(['assemble', examplePath('app.json')]);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.equal(run.error, undefined);
  const output = JSON.parse(run.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.command, 'assemble');
  assert.equal(output.values.apiClient.timeout, 5000);
  assert.equal(output.values.dbPool.idleTimeout, 8000);
  assert.equal(output.meta.engine, 'config-pack-assembler');
  assert.ok(Array.isArray(output.graph.nodes));
});

test('CLI 显式 --components-dir 组装钻石夹具并验证复用', () => {
  const run = runCli([
    'assemble',
    'examples/diamond/diamond-app.json',
    '--components-dir',
    'examples/diamond',
  ]);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const output = JSON.parse(run.stdout);
  assert.equal(output.ok, true);
  // CLI 输出是 JSON 序列化后的树，同一性无法跨进程保持；验证值与图去重即可
  assert.equal(output.values.throughMid.id, 'base-payload');
  assert.equal(output.values.direct.seed, 42);
  const keys = output.graph.nodes.map((n) => n.key);
  assert.ok(keys.includes('shared/base@1.0.0'));
  assert.equal(keys.filter((k) => k === 'shared/base@1.0.0').length, 1);
});

test('CLI 环失败：退出码 1，stderr JSON 含别名与定义位置', () => {
  const run = runCli([
    'assemble',
    fixturePath('cycle', 'root.json'),
    '--components-dir',
    fixturePath('cycle'),
  ]);
  assert.equal(run.status, 1);
  const payload = JSON.parse(run.stderr);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, 'CYCLE_DETECTED');
  assert.deepEqual(payload.error.details.aliases, ['b', 'a']);
  const text = JSON.stringify(payload);
  assert.match(text, /test\/fixtures\/cycle\/a\.json/);
  assert.match(text, /test\/fixtures\/cycle\/b\.json/);
  assert.match(text, /"alias":"b"/);
  assert.match(text, /"alias":"a"/);
});

test('CLI 私有项失败：退出码 1，诊断含 importAlias 与 private 定义位置', () => {
  const run = runCli([
    'assemble',
    fixturePath('private', 'root.json'),
    '--components-dir',
    fixturePath('private'),
  ]);
  assert.equal(run.status, 1);
  const payload = JSON.parse(run.stderr);
  assert.equal(payload.error.code, 'ITEM_NOT_PUBLIC');
  assert.equal(payload.error.details.importAlias, 'db');
  assert.match(payload.error.details.definition.location, /test\/fixtures\/private\/db\.json#\/private\/timeout/);
});

test('CLI 合法私有目录中的 ok-root 成功（公开路径不受影响）', () => {
  const run = runCli([
    'assemble',
    fixturePath('private', 'ok-root.json'),
    '--components-dir',
    fixturePath('private'),
  ]);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const output = JSON.parse(run.stdout);
  assert.equal(output.values.host, 'db.example.com');
  assert.deepEqual(output.values.pool, { size: 4 });
});

test('CLI help 退出码 0 且包含用法', () => {
  const run = runCli(['help']);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /cpa assemble/);
  assert.match(run.stdout, /--components-dir/);
});

test('CLI 缺少清单参数时退出码 2', () => {
  const run = runCli(['assemble']);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /缺少根清单路径/);
});

test('CLI --out 把结果写入工作区内文件', (t) => {
  const outFile = join(tmpDir, 'cli-out.json');
  rmSync(outFile, { force: true });
  mkdirSync(tmpDir, { recursive: true });
  t.after(() => rmSync(outFile, { force: true }));
  const run = runCli([
    'assemble',
    examplePath('app.json'),
    '--out',
    outFile,
  ]);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const onDisk = JSON.parse(readFileSync(outFile, 'utf8'));
  assert.equal(onDisk.values.apiClient.timeout, 5000);
});
