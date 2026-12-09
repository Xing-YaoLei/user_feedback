'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { createServer } = require('../src/server.js');

const workspace = path.resolve(__dirname, '..');
const SESSION = 'test-session';

async function start() {
  const { server, port } = await createServer({
    publicDir: path.join(workspace, 'src', 'public'),
    libDir: path.join(workspace, 'src', 'lib'),
    rollRoots: [path.join(workspace, 'sample', 'A'), path.join(workspace, 'sample', 'B')],
    port: 0,
  });
  const base = `http://127.0.0.1:${port}`;
  const get = (p, session = SESSION) => fetch(base + p, { headers: { 'X-Replay-Session': session } });
  const post = (p, session = SESSION) => fetch(base + p, { method: 'POST', headers: { 'X-Replay-Session': session } });
  return { server, port, base, get, post };
}

test('服务器：列出作业、静态页与共享库可访问', async () => {
  const { server, get } = await start();
  try {
    const rolls = await (await get('/api/rolls')).json();
    assert.equal(rolls.length, 2);
    assert.deepEqual(rolls.map((r) => r.name).sort(), ['A', 'B']);

    const index = await get('/');
    assert.equal(index.status, 200);
    assert.match(await index.text(), /套色底片看样台/);

    const lib = await get('/lib/engine.js');
    assert.equal(lib.status, 200);
  } finally {
    server.close();
  }
});

test('原件口按未压缩响应体计量，且 /api/reset 清零', async () => {
  const { server, get, post } = await start();
  const sid = 'meter-' + Math.random().toString(36).slice(2);
  try {
    await post('/api/reset', sid);
    const input = await get('/api/roll/A/input.json', sid);
    assert.equal(input.status, 200);
    const tile = await get('/api/roll/A/t/0-0.bin', sid);
    assert.equal(tile.status, 200);
    const tileBytes = new Uint8Array(await tile.arrayBuffer());
    assert.equal(tileBytes.length, 1024);

    const meters = await (await get('/api/meters', sid)).json();
    const inputSize = fs.statSync(path.join(workspace, 'sample', 'A', 'input.json')).size;
    assert.equal(meters.reads, 2);
    assert.equal(meters.bytes, inputSize + 1024);
    assert.ok(meters.bytes <= meters.limit);

    await post('/api/reset', sid);
    const after = await (await get('/api/meters', sid)).json();
    assert.equal(after.reads, 0);
    assert.equal(after.bytes, 0);
  } finally {
    server.close();
  }
});

test('不同会话的计量互不影响', async () => {
  const { server, get, post } = await start();
  try {
    await post('/api/reset', 's1');
    await post('/api/reset', 's2');
    await get('/api/roll/A/t/0-0.bin', 's1');
    const m1 = await (await get('/api/meters', 's1')).json();
    const m2 = await (await get('/api/meters', 's2')).json();
    assert.equal(m1.bytes, 1024);
    assert.equal(m2.bytes, 0);
  } finally {
    server.close();
  }
});

test('路径越界与未知资源返回 4xx，不泄漏目录外文件', async () => {
  const { server, get } = await start();
  try {
    const traversal = await get('/api/roll/A/' + encodeURIComponent('../input.json'));
    assert.ok(traversal.status === 403 || traversal.status === 404);
    const missing = await get('/api/roll/A/t/does-not-exist.bin');
    assert.equal(missing.status, 404);
    const unknownRoll = await get('/api/roll/Z/input.json');
    assert.equal(unknownRoll.status, 404);
  } finally {
    server.close();
  }
});
