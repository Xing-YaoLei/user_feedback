import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HlcIssuer } from '../src/issuer.ts';
import { FileClockStore } from '../src/store.ts';
import { compareTimestamps } from '../src/hlc.ts';
import { ManualClock, assertNoDuplicateTimestamps } from './support/harness.ts';

const T0 = 1_700_000_000_000;

describe('FileClockStore durability', () => {
  let base: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'hlc-store-'));
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('starts empty when no file exists', async () => {
    const store = new FileClockStore({ directory: join(base, 'state') });
    assert.equal(await store.read(), null);
    const { issuer } = await open(store);
    assert.equal(issuer.lastTimestamp, null);
    assert.equal(issuer.nextSeq, 0);
  });

  it('writes atomically and leaves no temporary files behind', async () => {
    const directory = join(base, 'state');
    const store = new FileClockStore({ directory, fileName: 'clock.json' });
    const { issuer } = await open(store);
    await issuer.issueLocal();
    await issuer.issueLocal();

    const entries = await readdir(directory);
    assert.deepEqual(entries.sort(), ['clock.json']);
    const text = await readFile(join(directory, 'clock.json'), 'utf8');
    const parsed = JSON.parse(text) as { records: unknown[] };
    assert.equal(parsed.records.length, 2);
    assert.ok(text.endsWith('\n'));
  });

  it('recovers a prior run after a simulated crash between writes', async () => {
    const directory = join(base, 'state');
    const store = new FileClockStore({ directory });
    const clock = new ManualClock(T0);
    const { issuer } = await open(store, clock);
    const first = await issuer.issueLocal();
    const second = await issuer.issueLocal();
    assert.deepEqual(second.timestamp, { physical: T0, logical: 1 });

    // Simulate a torn residue from a crashed writer: a stale temp file.
    await writeFile(join(directory, 'hlc-state.json.dead.tmp'), '{"garbage":true}');

    const reopenedStore = new FileClockStore({ directory });
    const record = await reopenedStore.read();
    assert.ok(record !== null);

    clock.rollBack(1_000); // wall behind the last issue
    const reopened = await open(reopenedStore, clock);
    assert.deepEqual(reopened.issuer.lastTimestamp, second.timestamp);

    const third = await reopened.issuer.issueLocal();
    assert.ok(compareTimestamps(third.timestamp, second.timestamp) > 0);
    assertNoDuplicateTimestamps(reopened.issuer.snapshot().records);
    assert.equal(third.seq, 2);
    void first;
  });

  it('rejects a truncated/corrupt snapshot instead of silently restarting', async () => {
    const directory = join(base, 'state');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'hlc-state.json'), '{"version":1,"records":[,]}');
    const store = new FileClockStore({ directory });
    await assert.rejects(
      HlcIssuer.open({ store, policy: { logicalBits: 4, maxRemoteLeadMs: 0 }, wallClock: () => T0 }),
      /could not read clock state/i,
    );
  });

  it('reports a write failure when the directory is replaced by a file', async () => {
    const directory = join(base, 'state');
    const store = new FileClockStore({ directory });
    const { issuer } = await open(store);
    await rm(directory, { recursive: true, force: true });
    await writeFile(directory, 'not a directory');
    const error = await issuer.issueLocal().then(
      () => null,
      (caught: Error) => caught,
    );
    assert.ok(error !== null);
    assert.equal((error as { code?: string }).code, 'CLOCK_WRITE_FAILED');
    assert.ok(issuer.isStopped);
  });
});

async function open(
  store: FileClockStore,
  clock: ManualClock = new ManualClock(T0),
): Promise<{ issuer: HlcIssuer }> {
  const issuer = await HlcIssuer.open({
    store,
    policy: { logicalBits: 8, maxRemoteLeadMs: 100 },
    wallClock: clock.now,
    pollIntervalMs: 1,
  });
  return { issuer };
}
