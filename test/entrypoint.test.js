'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const root = path.resolve(__dirname, '..');

test('package.json 声明了 main 入口与 npm test（node --test）', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.main, 'src/index.js');
  assert.ok(pkg.scripts && pkg.scripts.test, '必须提供 npm test');
  assert.match(pkg.scripts.test, /node --test/);
  assert.ok(fs.existsSync(path.join(root, pkg.main)));
});

test('模块入口导出编译/校验/溯源/编辑适配器的清晰 API', () => {
  const api = require(path.join(root, 'src', 'index.js'));
  for (const name of [
    'compileLayers',
    'validate',
    'validateCompiled',
    'validateLayers',
    'formatReport',
    'formatError',
    'jumpTargets',
    'createEditorLocator',
    'formatLocation',
    'parsePath',
    'ERROR_CODES',
    'CompileError',
    'RuleConfigError',
  ]) {
    assert.ok(api[name] !== undefined, `入口应导出 ${name}`);
  }
  assert.equal(typeof api.compileLayers, 'function');
  assert.equal(typeof api.validateLayers, 'function');
  assert.equal(typeof api.createEditorLocator, 'function');
});

test('examples/demo.js --check 作为真实子进程运行并通过全部关键断言（退出码 0）', () => {
  const stdout = execFileSync(process.execPath, [path.join(root, 'examples', 'demo.js'), '--check'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.match(stdout, /demo --check：全部关键不变量断言通过/);
});

test('examples/demo.js 默认运行输出包含三个题面情形的可跳转位置', () => {
  const stdout = execFileSync(process.execPath, [path.join(root, 'examples', 'demo.js')], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30000,
  });
  // 情形一：当前仍存在的两项
  assert.ok(stdout.includes('config/base/services.yaml:14:3'), '应输出 keep 元素位置');
  assert.ok(stdout.includes('overlays/readd.yaml:9:3'), '应输出重加元素位置');
  assert.ok(stdout.includes('重复'), '应渲染重复冲突说明');
  // 情形二：删除操作位置
  assert.ok(stdout.includes('overlays/remove-port.yaml:15:3'), '应输出删除操作位置');
  // 情形三：共享声明位置与两条规则
  assert.ok(stdout.includes('config/base/db.yaml:20:5'), '应输出共享声明位置');
  assert.ok(stdout.includes('port-gte-min-port'));
  assert.ok(stdout.includes('port-eq-expected-port'));
  // 健康场景
  assert.ok(stdout.includes('校验通过'));
});

test('npm test 脚本对应的测试目录存在且包含测试文件', () => {
  const testDir = path.join(root, 'test');
  const files = fs.readdirSync(testDir).filter((f) => f.endsWith('.test.js'));
  assert.ok(files.length >= 4, `应有多个测试文件，实际 ${files.length}`);
});
