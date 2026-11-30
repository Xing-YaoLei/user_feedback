import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';

import {
  BATCH_BEGIN,
  BATCH_COMMIT,
  FileJournal,
  type JournalEvent,
} from '../src/journal.ts';

const roots: string[] = [];
let dir: string;
let counter = 0;

beforeEach(() => {
  dir = mkdtempSync(join(import.meta.dirname, 'tmp-journal-'));
  roots.push(dir);
});

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function newPath(): string {
  counter += 1;
  return join(dir, `journal-${counter}.jsonl`);
}

function event(overrides: Partial<JournalEvent> = {}): JournalEvent {
  return {
    version: 1,
    at: '2026-01-01T00:00:00Z',
    changeId: 'change-1',
    type: 'change_started',
    ...overrides,
  };
}

function batchLines(events: JournalEvent[], batchId: string, commit = true): string {
  const lines = [
    JSON.stringify({ meta: BATCH_BEGIN, version: 1, batchId, count: events.length }),
    ...events.map((item) => JSON.stringify(item)),
  ];
  if (commit) {
    lines.push(JSON.stringify({ meta: BATCH_COMMIT, version: 1, batchId, count: events.length }));
  }
  return `${lines.join('\n')}\n`;
}

describe('FileJournal legacy behaviour', () => {
  it('appends single events durably and reads them back in order', () => {
    const path = newPath();
    const journal = new FileJournal(path);
    const first = event({ type: 'change_started' });
    const second = event({ type: 'cancel_accepted' });

    journal.append(first);
    journal.append(second);

    assert.deepEqual(journal.readAll(), [first, second]);
  });

  it('reads an empty or missing file as no events', () => {
    const path = newPath();
    const journal = new FileJournal(path);
    assert.deepEqual(journal.readAll(), []);

    writeFileSync(path, '');
    assert.deepEqual(journal.readAll(), []);
  });

  it('ignores a torn trailing line from a crash during a single append', () => {
    const path = newPath();
    const journal = new FileJournal(path);
    const kept = event();
    journal.append(kept);
    appendFileSync(path, '{"version":1,"at":"2026-01-01T00:00:00Z","changeId":"change-1","ty');

    assert.deepEqual(journal.readAll(), [kept]);
  });

  it('reports corruption in the middle of the file', () => {
    const path = newPath();
    const journal = new FileJournal(path);
    journal.append(event());
    journal.append(event({ type: 'cancel_accepted' }));
    journal.append(event({ type: 'abort_recorded' }));

    const lines = readFileSync(path, 'utf8').split('\n');
    lines[1] = '{"version":1,"changeId":';
    writeFileSync(path, lines.join('\n'));

    assert.throws(() => journal.readAll(), /corrupt journal .* line 2/);
  });

  it('still rejects an invalid event shape mid-file', () => {
    const path = newPath();
    const journal = new FileJournal(path);
    journal.append(event());
    writeFileSync(
      path,
      `${readFileSync(path, 'utf8')}${JSON.stringify({ version: 2, at: 'x', changeId: 'c', type: 't' })}\n${JSON.stringify(event({ type: 'abort_recorded' }))}\n`,
    );

    assert.throws(() => journal.readAll(), /corrupt journal .* line 2: unsupported journal version/);
  });
});

describe('FileJournal ordered batches', () => {
  it('writes a batch and reads it back flat and in order', () => {
    const path = newPath();
    const journal = new FileJournal(path);
    const a = event({ type: 'compensation_dispatched' });
    const b = event({ type: 'compensation_resolved' });

    const batchId = journal.appendBatch([a, b]);

    assert.equal(typeof batchId, 'string');
    assert.ok(batchId.length > 0);
    assert.deepEqual(journal.readAll(), [a, b]);
  });

  it('interleaves legacy records and batches in one file', () => {
    const path = newPath();
    const journal = new FileJournal(path);
    const legacyBefore = event({ type: 'change_started' });
    const batchOne = [event({ type: 'compensation_dispatched' }), event({ type: 'compensation_resolved' })];
    const legacyMiddle = event({ type: 'abort_recorded' });
    const batchTwo = [event({ type: 'change_started', changeId: 'change-2' })];

    journal.append(legacyBefore);
    journal.appendBatch(batchOne, { batchId: 'batch-one' });
    journal.append(legacyMiddle);
    journal.appendBatch(batchTwo, { batchId: 'batch-two' });

    assert.deepEqual(journal.readAll(), [legacyBefore, ...batchOne, legacyMiddle, ...batchTwo]);
  });

  it('returns the flat sequence from a fresh reader instance', () => {
    const path = newPath();
    const writer = new FileJournal(path);
    const first = event();
    const second = event({ type: 'compensation_resolved' });
    writer.append(first);
    writer.appendBatch([second]);

    assert.deepEqual(new FileJournal(path).readAll(), [first, second]);
  });

  it('writes nothing for an empty batch', () => {
    const path = newPath();
    const journal = new FileJournal(path);
    journal.appendBatch([]);

    assert.deepEqual(journal.readAll(), []);
  });

  it('writes a begin marker, the events, and a commit marker', () => {
    const path = newPath();
    const journal = new FileJournal(path);
    const first = event({ type: 'compensation_dispatched', stepId: 'reserve' });
    const second = event({ type: 'compensation_dispatched', stepId: 'ship' });

    journal.appendBatch([first, second], { batchId: 'both-compensations' });

    const records = readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(records, [
      { meta: BATCH_BEGIN, version: 1, batchId: 'both-compensations', count: 2 },
      first,
      second,
      { meta: BATCH_COMMIT, version: 1, batchId: 'both-compensations', count: 2 },
    ]);
  });

  it('rejects an event that would masquerade as a batch marker', () => {
    const path = newPath();
    const journal = new FileJournal(path);
    const disguised = { ...event(), meta: BATCH_BEGIN } as unknown as JournalEvent;

    assert.throws(() => journal.appendBatch([disguised]), /must not carry a meta field/);
    assert.throws(() => journal.append(disguised), /must not carry a meta field/);
    assert.equal(existsSync(path), false);
    assert.deepEqual(journal.readAll(), []);
  });

  it('rejects an invalid event without touching the file', () => {
    const path = newPath();
    const journal = new FileJournal(path);
    journal.append(event());
    const before = readFileSync(path, 'utf8');

    const bad = { ...event({ type: 'compensation_resolved' }), version: 9 } as unknown as JournalEvent;
    assert.throws(() => journal.appendBatch([event(), bad]), /invalid journal event 2/);
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.deepEqual(journal.readAll(), [event()]);
  });
});

describe('FileJournal batch recovery', () => {
  it('drops a half-written batch even when its event lines parse', () => {
    const path = newPath();
    const legacy = event({ type: 'change_started' });
    const orphaned = [
      event({ type: 'compensation_dispatched' }),
      event({ type: 'compensation_resolved' }),
    ];
    // begin marker + both events, but the process died before the commit marker.
    writeFileSync(path, `${JSON.stringify(legacy)}\n` + batchLines(orphaned, 'torn-batch', false));

    // Each orphaned event line parses on its own...
    for (const line of readFileSync(path, 'utf8').trim().split('\n').slice(2)) {
      assert.doesNotThrow(() => JSON.parse(line));
    }
    // ...but the batch as a whole never committed, so it is not recovered.
    assert.deepEqual(new FileJournal(path).readAll(), [legacy]);
  });

  it('drops a batch whose final line was cut mid-write', () => {
    const path = newPath();
    const legacy = event({ type: 'change_started' });
    const complete = event({ type: 'compensation_dispatched' });
    writeFileSync(path, `${JSON.stringify(legacy)}\n`);
    appendFileSync(path, batchLines([complete], 'cut-batch', false));
    appendFileSync(path, '{"version":1,"at":"2026-01-01T00:00:00Z","changeId":"change-1","ty');

    const journal = new FileJournal(path);
    assert.deepEqual(journal.readAll(), [legacy]);
  });

  it('keeps complete batches that precede an uncommitted trailing one', () => {
    const path = newPath();
    const legacy = event({ type: 'change_started' });
    const committed = [event({ type: 'compensation_dispatched' })];
    const orphaned = [event({ type: 'compensation_resolved' })];

    writeFileSync(
      path,
      `${JSON.stringify(legacy)}\n${batchLines(committed, 'commit-1')}${batchLines(orphaned, 'torn-2', false)}`,
    );

    assert.deepEqual(new FileJournal(path).readAll(), [legacy, ...committed]);
  });

  it('reports a multi-line orphan in the middle of the file as corruption', () => {
    const path = newPath();
    const orphaned = [event({ type: 'compensation_dispatched' })];
    const later = event({ type: 'abort_recorded' });
    writeFileSync(path, `${batchLines(orphaned, 'mid', false)}${JSON.stringify(later)}\n`);

    assert.throws(() => new FileJournal(path).readAll(), /corrupt journal/);
  });

  it('reports a batch whose commit count does not match its events', () => {
    const path = newPath();
    const events = [event(), event({ type: 'compensation_resolved' })];
    const lines = [
      JSON.stringify({ meta: BATCH_BEGIN, version: 1, batchId: 'mismatch', count: 3 }),
      ...events.map((item) => JSON.stringify(item)),
      JSON.stringify({ meta: BATCH_COMMIT, version: 1, batchId: 'mismatch', count: 3 }),
    ];
    writeFileSync(path, `${lines.join('\n')}\n`);

    assert.throws(() => new FileJournal(path).readAll(), /batch has 2 of 3 events/);
  });

  it('resumes appending after recovery from a torn batch', () => {
    const path = newPath();
    const legacy = event({ type: 'change_started' });
    const orphaned = [
      event({ type: 'compensation_dispatched' }),
      event({ type: 'compensation_resolved' }),
    ];
    writeFileSync(path, `${JSON.stringify(legacy)}\n${batchLines(orphaned, 'torn', false)}`);

    // A new process starts, observes the torn batch, and writes another batch.
    const resumed = new FileJournal(path);
    const recovery = [
      event({ type: 'compensation_dispatched', stepId: 'a' }),
      event({ type: 'compensation_resolved', stepId: 'a' }),
    ];
    const batchId = resumed.appendBatch(recovery, { batchId: 'recovered-batch' });

    assert.equal(batchId, 'recovered-batch');
    assert.deepEqual(new FileJournal(path).readAll(), [legacy, ...recovery]);
    // The torn batch was truncated away rather than left behind.
    assert.ok(!readFileSync(path, 'utf8').includes('"batchId":"torn"'));
  });

  it('resumes appending after a legacy log ending with a torn single event', () => {
    const path = newPath();
    const legacy = event({ type: 'change_started' });
    writeFileSync(path, `${JSON.stringify(legacy)}\n{"version":1,"at":"2026-01`);

    const journal = new FileJournal(path);
    journal.append(event({ type: 'cancel_accepted' }));

    assert.deepEqual(new FileJournal(path).readAll(), [
      legacy,
      event({ type: 'cancel_accepted' }),
    ]);
  });

  it('round-trips the scenario: legacy log + torn two-event batch + recovered batch', () => {
    const path = newPath();
    const oldRecord = event({ type: 'change_started' });

    // Step 1: a legacy single-event log.
    new FileJournal(path).append(oldRecord);

    // Step 2: a process tried to commit two compensating steps as one unit and
    // died after writing the begin marker and both records, but before the
    // commit marker.
    const tornSteps = [
      event({ type: 'compensation_dispatched', stepId: 'reserve' }),
      event({ type: 'compensation_dispatched', stepId: 'ship' }),
    ];
    writeFileSync(path, `${readFileSync(path, 'utf8')}${batchLines(tornSteps, 'torn-2', false)}`);

    // Interrupted history is legacy-only.
    assert.deepEqual(new FileJournal(path).readAll(), [oldRecord]);

    // Step 3: restart, recover, then write another complete batch.
    const journal = new FileJournal(path);
    const recovered = [
      event({ type: 'compensation_dispatched', stepId: 'reserve' }),
      event({ type: 'compensation_resolved', stepId: 'reserve' }),
    ];
    journal.appendBatch(recovered);

    // Step 4: replay reads the old record and the recovered complete batch in
    // order, with nothing from the torn batch.
    const replay = new FileJournal(path).readAll();
    assert.deepEqual(replay, [oldRecord, ...recovered]);
    assert.equal(replay.length, 3);
  });

  it('keeps a non-newline-terminated committed batch readable and appendable', () => {
    const path = newPath();
    const batch = [event({ type: 'compensation_dispatched' })];
    const text = batchLines(batch, 'no-newline').replace(/\n$/, '');
    writeFileSync(path, text);

    assert.deepEqual(new FileJournal(path).readAll(), batch);

    const journal = new FileJournal(path);
    journal.append(event({ type: 'cancel_accepted' }));
    assert.deepEqual(new FileJournal(path).readAll(), [batch[0], event({ type: 'cancel_accepted' })]);
    assert.ok(readFileSync(path, 'utf8').endsWith('\n'));
  });

  it('supports many batches in one file without losing order', () => {
    const path = newPath();
    const journal = new FileJournal(path);
    const expected: JournalEvent[] = [];
    for (let index = 0; index < 25; index += 1) {
      const batch = [event({ stepId: `s${index}`, type: 'compensation_dispatched' })];
      journal.appendBatch(batch, { batchId: `b-${index}` });
      expected.push(...batch);
    }

    assert.deepEqual(new FileJournal(path).readAll(), expected);
  });

  it('never exposes a partial batch for any truncation point of a real write', () => {
    const path = newPath();
    const legacy = event({ type: 'change_started' });
    const batch = [
      event({ type: 'compensation_dispatched', stepId: 'reserve' }),
      event({ type: 'compensation_dispatched', stepId: 'ship' }),
    ];

    const writer = new FileJournal(path);
    writer.append(legacy);
    writer.appendBatch(batch, { batchId: 'atomic' });
    const complete = readFileSync(path);
    const legacyJsonLength = Buffer.byteLength(JSON.stringify(legacy), 'utf8');
    const legacyLength = legacyJsonLength + 1;

    for (let cut = 0; cut <= complete.length; cut += 1) {
      const truncated = newPath();
      writeFileSync(truncated, complete.subarray(0, cut));
      const seen = new FileJournal(truncated).readAll();
      if (cut < legacyJsonLength) {
        // The legacy line itself is all-or-nothing as well.
        assert.deepEqual(seen, [], `cut ${cut}`);
      } else if (cut < complete.length - 1) {
        // Inside the batch: nothing from it may surface.
        assert.deepEqual(seen, [legacy], `cut ${cut}`);
      } else if (cut < complete.length) {
        // Only the final newline is missing; every record is still complete.
        assert.deepEqual(seen, [legacy, ...batch], `cut ${cut}`);
      } else {
        assert.deepEqual(seen, [legacy, ...batch], `cut ${cut}`);
      }
    }
  });

  it('recovers and appends at every truncation point of a batch', () => {
    const path = newPath();
    const legacy = event({ type: 'change_started' });
    const batch = [
      event({ type: 'compensation_dispatched', stepId: 'reserve' }),
      event({ type: 'compensation_dispatched', stepId: 'ship' }),
    ];
    const writer = new FileJournal(path);
    writer.append(legacy);
    writer.appendBatch(batch, { batchId: 'atomic' });
    const complete = readFileSync(path);
    const legacyJson = Buffer.from(JSON.stringify(legacy), 'utf8');
    const legacyJsonLength = legacyJson.length;
    const legacyLineLength = legacyJsonLength + 1;
    // The batch tail only needs truncating up to the last byte of the batch.
    const batchStart = legacyLineLength;
    const batchEnd = complete.length;
    const batchOnly = complete.subarray(batchStart);

    for (let batchCut = 0; batchCut < batchOnly.length; batchCut += 1) {
      const truncated = newPath();
      writeFileSync(truncated, Buffer.concat([legacyJson, Buffer.from('\n'), batchOnly.subarray(0, batchCut)]));
      const resumed = new FileJournal(truncated);
      const followUp = [event({ type: 'compensation_resolved', stepId: 'reserve' })];
      resumed.appendBatch(followUp, { batchId: 'after-crash' });

      const seen = new FileJournal(truncated).readAll();
      // Losing only the final newline still leaves every record complete, so
      // the batch legitimately survives; any earlier cut discards it whole.
      const expected = batchCut === batchOnly.length - 1 ? [legacy, ...batch, ...followUp] : [legacy, ...followUp];
      assert.deepEqual(seen, expected, `cut ${batchStart + batchCut}`);
    }

    // Also cover truncations inside the legacy line itself.
    for (let cut = 0; cut < legacyJsonLength; cut += 1) {
      const truncated = newPath();
      writeFileSync(truncated, legacyJson.subarray(0, cut));
      const resumed = new FileJournal(truncated);
      const followUp = [event({ type: 'compensation_resolved', stepId: 'reserve' })];
      resumed.appendBatch(followUp, { batchId: 'after-crash' });

      assert.deepEqual(new FileJournal(truncated).readAll(), followUp, `cut ${cut}`);
    }

    // A complete legacy line without a trailing newline must also survive.
    const noNewline = newPath();
    writeFileSync(noNewline, legacyJson);
    const resumed = new FileJournal(noNewline);
    const followUp = [event({ type: 'compensation_resolved', stepId: 'reserve' })];
    resumed.appendBatch(followUp, { batchId: 'after-crash' });
    assert.deepEqual(new FileJournal(noNewline).readAll(), [legacy, ...followUp]);
  });
});
