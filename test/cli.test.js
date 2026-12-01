import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { writeFileSync, rmSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const cliPath = join(root, 'src', 'cli.js');
const scratchPlan = join(root, '.scratch-plan.json');

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd: root, encoding: 'utf8' });
}

after(() => {
  rmSync(scratchPlan, { force: true });
});

describe('CLI 子进程', () => {
  test('plan spec-stall：退出 0，stdout 是含 6 个卡点实例的 JSON，stderr 渲染值班报告', () => {
    const r = runCli(['plan', 'examples/spec-stall.json']);
    assert.equal(r.status, 0, `stderr: ${r.stderr}\nstdout: ${r.stdout}`);

    const plan = JSON.parse(r.stdout);
    assert.equal(plan.stalled, true);
    assert.deepEqual(plan.batch, []);
    assert.equal(plan.blocked.length, 6);

    const bridge = plan.blocked.find((b) => b.id === 'shared-db');
    assert.ok(bridge, 'shared-db 应在卡点列表');
    assert.deepEqual(bridge.blockers.map((b) => b.group).sort(), ['rg-cache', 'rg-db']);
    assert.ok(bridge.blockers.every((b) => b.reason === 'min-ready'));

    assert.match(r.stderr, /无法继续推进，6 个实例被以下冗余组卡住/);
    assert.match(r.stderr, /实例 shared-db（所属组: rg-db、rg-cache）/);
  });

  test('run headline 脚本：退出码 2，批次序列与失败报告写入 JSON', () => {
    const r = runCli(['run', 'examples/spec-headline.json', 'examples/script-headline.json']);
    assert.equal(r.status, 2, `stdout: ${r.stdout.slice(0, 500)}`);

    const out = JSON.parse(r.stdout);
    assert.equal(out.status, 'stalled');
    assert.deepEqual(out.batches, [
      ['a1', 'a2', 'b1', 'b2'],
      ['x'],
      ['a3'],
    ]);
    assert.deepEqual(out.finalPhase, {
      a1: 'failed',
      a2: 'updated',
      a3: 'updated',
      b1: 'updated',
      b2: 'updated',
      x: 'updated',
    });
    assert.deepEqual(out.report.failures.map((f) => f.id), ['a1']);
    assert.match(r.stderr, /失败实例（需值班处理）/);
    assert.match(r.stderr, /a1\[rg-a\]/);
  });

  test('run 一个可全部成功的脚本时退出码 0', () => {
    const r = runCli(['run', 'test/fixtures/cli-ok-spec.json', 'test/fixtures/cli-ok-script.json']);
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.status, 'completed');
    assert.deepEqual(out.batches, [['only']]);
    assert.deepEqual(out.finalPhase, { only: 'updated' });
  });

  test('非法规格退出码 1，stderr 给出校验错误', () => {
    const r = runCli(['plan', 'test/fixtures/bad-spec.json']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /规格校验失败/);
    assert.match(r.stderr, /missing-group/);
  });

  test('无参数打印用法并退出 0；未知命令退出 1', () => {
    const help = runCli([]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /config-rollout —/);
    assert.match(help.stdout, /config-rollout plan/);

    const unknown = runCli(['does-not-exist']);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /未知命令: does-not-exist/);
  });

  test('report 子命令把 plan JSON 渲染为可读文本', () => {
    const planned = runCli(['plan', 'examples/spec-stall.json']);
    assert.equal(planned.status, 0);
    writeFileSync(scratchPlan, planned.stdout);

    const r = runCli(['report', '.scratch-plan.json']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /无法继续推进/);
    assert.match(r.stdout, /cache-c1/);
  });
});
