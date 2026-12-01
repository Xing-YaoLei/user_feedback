import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnNodeScript, ROOT } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const demo = path.resolve(here, '..', 'examples', 'walkthrough.js');

describe('examples/walkthrough.js 端到端演示', () => {
  test('演示脚本以退出码 0 跑完发布/来源/更新/三层回退/环/回收全故事', async () => {
    const r = await spawnNodeScript(demo);
    assert.equal(r.code, 0, `演示脚本失败：\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
    assert.match(r.stdout, /发布 r1/);
    assert.match(r.stdout, /回退成功/);
    assert.match(r.stdout, /team\.storage@1\.0\.0/);
    assert.match(r.stdout, /引用环/);
    assert.match(r.stdout, /已过保留期被回收/);
    assert.ok(r.stderr === '' || !/AssertionError|Error:/.test(r.stderr), `演示有错误输出：${r.stderr}`);
    // 演示数据落在工作区内
    assert.ok(demo.startsWith(ROOT));
  }, { timeout: 60000 });
});
