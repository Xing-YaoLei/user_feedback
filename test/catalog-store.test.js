import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { CatalogStore, loadCatalogFile, readJsonFile, DiscoveryError } from '../src/index.js';
import { FakeClock, headlineFixture, endpoint } from './helpers.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('CatalogStore returns deep-cloned snapshots and stable content digest', () => {
  const store = new CatalogStore({
    version: 'v1',
    entries: [endpoint({ id: 'a' }), endpoint({ id: 'b', priority: 2 })],
  });
  const snap1 = store.getSnapshot();
  const snap2 = store.getSnapshot();
  assert.deepEqual(snap1, snap2);
  assert.notEqual(snap1.entries, snap2.entries, '快照必须是深拷贝，调用方修改不影响存储');
  assert.equal(store.version, 'v1');
  assert.match(store.digest, /^[0-9a-f]{64}$/);

  snap1.entries[0].id = 'mutated';
  assert.equal(store.getSnapshot().entries[0].id, 'a');
});

test('controllable clock stamps catalog updates deterministically and history is retained', () => {
  const clock = new FakeClock('2026-12-02T08:00:00.000Z');
  const store = new CatalogStore({ clock: clock.clock, entries: [endpoint({ id: 'a' })], version: 'v1' });
  assert.equal(store.getSnapshot().updatedAt, null);

  clock.tick(3600_000); // 推进 1 小时
  const updated = store.update([endpoint({ id: 'a' }), endpoint({ id: 'b' })], { version: 'v2' });
  assert.equal(updated.version, 'v2');
  assert.equal(updated.updatedAt, '2026-12-02T09:00:00.000Z');
  assert.equal(store.history.length, 2);

  const pinned = store.getSnapshot('v1');
  assert.equal(pinned.version, 'v1');
  assert.equal(pinned.entryCount, 1);
  assert.equal(store.getSnapshot('v2').entryCount, 2);

  assert.throws(
    () => store.getSnapshot('does-not-exist'),
    (error) => error instanceof DiscoveryError && error.code === 'CATALOG_VERSION_NOT_FOUND',
  );
});

test('catalog update flips the selection while pinned old version stays stable for the same request', () => {
  const fixture = headlineFixture(); // v1：p1 被陷阱阻断 → p2 + b1
  const clock = new FakeClock('2026-12-02T10:00:00.000Z');
  const store = new CatalogStore({ clock: clock.clock, catalog: fixture.catalog });

  const first = store.resolve(fixture.request);
  assert.equal(first.ok, true);
  assert.equal(first.selected.roles.primary.endpoint.id, 'p2');
  assert.equal(first.selected.roles.backup.endpoint.id, 'b1');

  // 目录更新 v2：新增与 p1 在故障区、出口上都隔开的备用 b4。
  clock.tick(60_000);
  const v2Entries = [
    ...fixture.entries,
    endpoint({ id: 'b4', role: 'backup', priority: 4, zone: 'z-e', egress: 'g-e' }),
  ];
  store.update(v2Entries, { version: 'headline-v2' });

  const latest = store.resolve(fixture.request);
  assert.equal(latest.catalog.version, 'headline-v2');
  assert.equal(latest.selected.roles.primary.endpoint.id, 'p1', '更新后首选主端点重新可配，选择应回到 p1');
  assert.equal(latest.selected.roles.backup.endpoint.id, 'b4');
  assert.deepEqual(latest.selected.skippedPrimaryEndpointIds, []);

  // 同一份请求固定到 v1 目录版本：结果仍必须是 p2 + b1，且解释稳定。
  const pinnedV1 = store.resolve({ ...fixture.request, catalogVersion: 'headline-v1' });
  assert.equal(pinnedV1.catalog.version, 'headline-v1');
  assert.equal(pinnedV1.selected.roles.primary.endpoint.id, 'p2');
  assert.equal(pinnedV1.selected.roles.backup.endpoint.id, 'b1');
  assert.deepEqual(pinnedV1.explanation, first.explanation);

  // 同一快照上重复解析完全一致。
  assert.deepStrictEqual(store.resolve(fixture.request), latest);
});

test('file adapter loads workspace examples and workspace-local temp JSON', () => {
  const exampleCatalog = loadCatalogFile(path.join(ROOT, 'examples', 'catalog.json'));
  assert.equal(exampleCatalog.entryCount, 7);
  assert.equal(exampleCatalog.version, 'catalog-2026-12-02-v1');

  const tempDir = path.join(ROOT, 'test', 'tmp');
  mkdirSync(tempDir, { recursive: true });
  const tempFile = path.join(tempDir, 'catalog.tmp.json');
  try {
    writeFileSync(
      tempFile,
      JSON.stringify({ version: 'tmp-v1', entries: [endpoint({ id: 'tmp-1' })] }),
      'utf8',
    );
    const loaded = loadCatalogFile(tempFile);
    assert.equal(loaded.entryCount, 1);
    assert.equal(loaded.entries[0].id, 'tmp-1');

    const parsed = readJsonFile(tempFile);
    assert.equal(parsed.version, 'tmp-v1');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    assert.equal(existsSync(tempDir), false);
  }

  assert.throws(
    () => readJsonFile(path.join(ROOT, 'examples', 'does-not-exist.json')),
    (error) => error instanceof DiscoveryError && error.code === 'FILE_NOT_FOUND',
  );
});
