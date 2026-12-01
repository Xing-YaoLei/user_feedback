'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PayloadStore, ErrorCodes } = require('../src');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payload-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('put writes exactly one body file with a deterministic name', async (t) => {
  const dir = tempDir(t);
  const store = new PayloadStore({ dir });
  await store.init();
  const size = store.put('m-1', 'hello payload');
  assert.equal(size, 'hello payload'.length);
  assert.equal(store.fileName('m-1'), store.fileName('m-1'));
  assert.deepEqual(await store.listFiles(), [store.fileName('m-1')]);
  assert.equal(await fsp.readFile(store.filePath('m-1'), 'utf8'), 'hello payload');
  assert.equal(store.refs('m-1'), 0);
});

test('the payload file is unlinked only after the last reference is released', async (t) => {
  const dir = tempDir(t);
  const store = new PayloadStore({ dir });
  await store.init();
  store.put('m-1', 'abc');

  assert.equal(store.retain('m-1'), true);
  assert.equal(store.retain('m-1'), true);
  store.release('m-1');
  assert.equal(store.has('m-1'), true);

  store.release('m-1');
  await store.removed('m-1');
  assert.equal(store.has('m-1'), false);
  assert.equal(fs.existsSync(store.filePath('m-1')), false);
  assert.deepEqual(await store.listFiles(), []);
});

test('retain after reclaim begins returns false', async (t) => {
  const dir = tempDir(t);
  const store = new PayloadStore({ dir });
  await store.init();
  store.put('m-1', 'abc');
  assert.equal(store.retain('m-1'), true);
  store.release('m-1'); // reaches zero, removal starts
  assert.equal(store.retain('m-1'), false);
  await store.removed('m-1');
  assert.equal(store.has('m-1'), false);
});

test('open refuses a payload once reclamation has begun', async (t) => {
  const dir = tempDir(t);
  const store = new PayloadStore({ dir });
  await store.init();
  store.put('m-1', 'abc');
  store.retain('m-1');
  store.release('m-1'); // last reference: removal starts
  await assert.rejects(store.open('m-1'), (error) => error.code === ErrorCodes.PAYLOAD_GONE);
  await store.removed('m-1');
  assert.equal(store.has('m-1'), false);
});

test('open streams the body while a reference is held', async (t) => {
  const dir = tempDir(t);
  const store = new PayloadStore({ dir });
  await store.init();
  store.put('m-1', 'abc');
  store.retain('m-1');
  const stream = await store.open('m-1', { chunkSize: 1 });
  const parts = [];
  for await (const chunk of stream) parts.push(chunk);
  assert.equal(Buffer.concat(parts).toString(), 'abc');
  store.release('m-1');
});

test('chunk size bounds every emitted chunk', async (t) => {
  const dir = tempDir(t);
  const store = new PayloadStore({ dir, chunkSize: 4 });
  await store.init();
  const body = 'abcdefghijklmnopqrstuvwxyz';
  store.put('m-1', body);
  store.retain('m-1');
  const stream = await store.open('m-1');
  const lengths = [];
  const parts = [];
  for await (const chunk of stream) {
    lengths.push(chunk.length);
    parts.push(chunk);
  }
  store.release('m-1');
  assert.ok(lengths.every((n) => n <= 4));
  assert.ok(lengths.length > 1);
  assert.equal(Buffer.concat(parts).toString(), body);
});

test('storing the same id twice is rejected', async (t) => {
  const dir = tempDir(t);
  const store = new PayloadStore({ dir });
  await store.init();
  store.put('m-1', 'abc');
  assert.throws(() => store.put('m-1', 'def'), (error) => error.code === ErrorCodes.DUPLICATE_MESSAGE);
  assert.equal(await fsp.readFile(store.filePath('m-1'), 'utf8'), 'abc');
});

test('reading a missing payload reports PAYLOAD_GONE', async (t) => {
  const dir = tempDir(t);
  const store = new PayloadStore({ dir });
  await store.init();
  await assert.rejects(store.open('nope'), (error) => error.code === ErrorCodes.PAYLOAD_GONE);
});

test('binary payloads round-trip byte for byte', async (t) => {
  const dir = tempDir(t);
  const store = new PayloadStore({ dir, chunkSize: 64 });
  await store.init();
  const bytes = Buffer.alloc(4096);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 256;
  store.put('bin', bytes);
  store.retain('bin');
  const roundTripped = await store.readAll('bin');
  store.release('bin');
  assert.deepEqual(roundTripped, bytes);
});
