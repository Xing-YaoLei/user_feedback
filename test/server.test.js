import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createDiscoveryServer, createDiscoveryService, discoverCombination, loadCatalogFile } from '../src/index.js';
import { endpoint } from './helpers.js';

const ROOT = path.resolve(import.meta.dirname, '..');

async function readExampleRequest(name) {
  return JSON.parse(await readFile(path.join(ROOT, 'examples', name), 'utf8'));
}

async function startServer(options = {}) {
  const { catalogFile = path.join(ROOT, 'examples', 'catalog.json'), ...serverOptions } = options;
  const catalog = loadCatalogFile(catalogFile);
  const service = createDiscoveryService({ catalog });
  const handle = createDiscoveryServer({ service, ...serverOptions });
  const address = await handle.start(0, '127.0.0.1');
  return { handle, address, service };
}

test('HTTP health route reports the service', async (t) => {
  const { handle, address } = await startServer();
  t.after(() => handle.stop());

  const response = await fetch(`${address.url}/health`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, 'code-230-combination-discovery');
});

test('POST /v1/combinations returns the headline group through the subscriber client', async (t) => {
  const { handle, address } = await startServer();
  t.after(() => handle.stop());

  const request = await readExampleRequest('request.primary-backup.json');
  const result = await discoverCombination(address.url, request);
  assert.equal(result.ok, true);
  assert.equal(result.selected.roles.primary.endpoint.id, 'ord-p2');
  assert.equal(result.selected.roles.backup.endpoint.id, 'ord-b1');
  assert.deepEqual(result.selected.skippedPrimaryEndpointIds, ['ord-p1']);

  // 裸 fetch 直接打接口也应得到同样信封。
  const raw = await fetch(`${address.url}/v1/combinations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
  assert.equal(raw.status, 200);
  const rawBody = await raw.json();
  assert.equal(rawBody.combinationId, result.combinationId);
});

test('HTTP blocked result is 200 with ok:false and conflict constraints', async (t) => {
  const { handle, address } = await startServer({
    catalogFile: path.join(ROOT, 'examples', 'catalog.blocked-separation.json'),
  });
  t.after(() => handle.stop());

  const blockedRequest = await readExampleRequest('request.blocked-separation.json');
  const response = await fetch(`${address.url}/v1/combinations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(blockedRequest),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.code, 'SEPARATION_CONFLICT');
  assert.ok(body.conflicts.some((c) => c.code === 'SHARED_ZONE'));
});

test('HTTP accepts inline { catalog, request } for stateless resolution', async (t) => {
  const { handle, address } = await startServer();
  t.after(() => handle.stop());

  const inlineCatalog = {
    version: 'inline',
    entries: [
      endpoint({ id: 'p', role: 'primary', zone: 'z1', egress: 'g1' }),
      endpoint({ id: 'b', role: 'backup', zone: 'z2', egress: 'g2' }),
    ],
  };
  const inlineRequest = {
    roles: { primary: { capabilities: ['cap.a'] }, backup: { capabilities: ['cap.a'] } },
    separation: { zone: true, egress: true },
  };
  const response = await fetch(`${address.url}/v1/combinations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ catalog: inlineCatalog, request: inlineRequest }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.selected.roles.primary.endpoint.id, 'p');
  assert.equal(body.selected.roles.backup.endpoint.id, 'b');
});

test('HTTP malformed JSON and unknown routes return 400/404', async (t) => {
  const { handle, address } = await startServer();
  t.after(() => handle.stop());

  const bad = await fetch(`${address.url}/v1/combinations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: 'not-json',
  });
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.equal(badBody.ok, false);
  assert.equal(badBody.error.code, 'HTTP_BAD_REQUEST');

  const missing = await fetch(`${address.url}/no/such/route`);
  assert.equal(missing.status, 404);
});

test('subscriber client accepts an injected fetch adapter and posts the request', async () => {
  const request = { hello: 'world' };
  /** @type {string|undefined} */
  let calledUrl;
  /** @type {RequestInit|undefined} */
  let calledInit;
  const fakeFetch = async (url, init) => {
    calledUrl = String(url);
    calledInit = init;
    return new Response(JSON.stringify({ ok: true, adapter: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const payload = await discoverCombination('http://adapter.example:9000', request, { fetchImpl: fakeFetch });
  assert.equal(calledUrl, 'http://adapter.example:9000/v1/combinations');
  assert.equal(calledInit?.method, 'POST');
  assert.equal(JSON.parse(String(calledInit?.body)).hello, 'world');
  assert.equal(payload.adapter, true);
});
