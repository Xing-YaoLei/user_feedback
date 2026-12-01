import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
const NODE = process.execPath;

function runCli(args) {
  return spawnSync(NODE, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

test('cli --help prints usage and exits 0', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /组合发现接口/);
  assert.match(result.stdout, /resolve --catalog/);
});

test('cli resolve selects the headline group from example files (exit 0)', () => {
  const result = runCli([
    'resolve',
    '--catalog', 'examples/catalog.json',
    '--request', 'examples/request.primary-backup.json',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.selected.roles.primary.endpoint.id, 'ord-p2');
  assert.equal(payload.selected.roles.backup.endpoint.id, 'ord-b1');
  assert.deepEqual(payload.selected.skippedPrimaryEndpointIds, ['ord-p1']);
  assert.ok(payload.explanation.some((line) => line.includes('跳过该主端点')));
});

test('cli demo runs the built-in headline scenario and exits 0', () => {
  const result = runCli(['demo']);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.selected.roles.primary.endpoint.id, 'ord-p2');
  assert.equal(payload.selected.roles.backup.endpoint.id, 'ord-b1');
});

test('cli blocked-missing example exits 3 with blocked roles', () => {
  const result = runCli([
    'resolve',
    '--catalog', 'examples/catalog.json',
    '--request', 'examples/request.blocked-missing.json',
  ]);
  assert.equal(result.status, 3, `expected exit 3, got ${result.status}: ${result.stdout}${result.stderr}`);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'MISSING_ROLE_ENDPOINT');
  assert.equal(payload.blockedRoles[0].role, 'backup');
  assert.equal(payload.blockedRoles[0].reasonCode, 'NO_CAPABILITY_MATCH');
});

test('cli blocked-separation example exits 3 with conflict constraints', () => {
  const result = runCli([
    'resolve',
    '--catalog', 'examples/catalog.blocked-separation.json',
    '--request', 'examples/request.blocked-separation.json',
  ]);
  assert.equal(result.status, 3, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'SEPARATION_CONFLICT');
  assert.ok(payload.conflicts.some((c) => c.code === 'SHARED_ZONE' && c.sharedValue === 'zone-a'));
});

test('cli compact output is a single JSON document', () => {
  const result = runCli([
    'demo', '--compact',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  const payload = JSON.parse(lines[0]);
  assert.equal(payload.ok, true);
});

test('cli missing arguments exits 2 with usage on stderr', () => {
  const result = runCli(['resolve']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--catalog/);
});

test('cli missing catalog file exits 2 and reports FILE_NOT_FOUND', () => {
  const result = runCli([
    'resolve',
    '--catalog', 'examples/nope.json',
    '--request', 'examples/request.primary-backup.json',
  ]);
  assert.equal(result.status, 2);
  const errorPayload = JSON.parse(result.stderr);
  assert.equal(errorPayload.error.code, 'FILE_NOT_FOUND');
});

test('cli serve boots HTTP service on ephemeral port and answers discovery', async (t) => {
  const child = spawn(NODE, [CLI, 'serve', '--catalog', 'examples/catalog.json', '--port', '0', '--host', '127.0.0.1'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  /** @type {string[]} */
  const stderrChunks = [];
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk.toString()));
  // 在 spawn 后立即登记 exit Promise，避免测试结束后再监听已触发的事件。
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  let stopped = false;
  const stopChild = async () => {
    if (stopped) return;
    stopped = true;
    child.kill('SIGTERM');
    await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  };
  t.after(stopChild);

  const baseUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('serve 启动超时')), 10_000);
    child.stdout.on('data', (chunk) => {
      const match = chunk.toString().match(/组合发现服务已启动：(http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const request = JSON.parse(await readFile(path.join(ROOT, 'examples', 'request.primary-backup.json'), 'utf8'));
  const response = await fetch(`${baseUrl}/v1/combinations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.selected.roles.primary.endpoint.id, 'ord-p2');
  assert.equal(body.selected.roles.backup.endpoint.id, 'ord-b1');

  await stopChild();
  assert.equal(stderrChunks.join('').includes('Error'), false);
});
