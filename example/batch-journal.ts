/**
 * End-to-end walk-through of the batch journal, runnable as:
 *
 *   node example/batch-journal.ts
 *
 * It leaves its log next to itself in `example/journal.jsonl`.
 */

import { appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { FileJournal, type JournalEvent } from '../src/index.ts';

const path = join(import.meta.dirname, 'journal.jsonl');
rmSync(path, { force: true });

const at = '2026-01-01T00:00:00Z';
const oldRecord: JournalEvent = { version: 1, at, changeId: 'change-1', type: 'change_started' };

// 1. A legacy single-record append.
new FileJournal(path).append(oldRecord);

// 2. A crash: only the begin marker and two events reached disk, no commit.
const tornSteps: JournalEvent[] = [
  { version: 1, at, changeId: 'change-1', type: 'compensation_dispatched', stepId: 'reserve' },
  { version: 1, at, changeId: 'change-1', type: 'compensation_dispatched', stepId: 'ship' },
];
writeTornBatch(path, tornSteps);

console.log('after crash: ', new FileJournal(path).readAll());

// 3. Restart, then record another complete batch.
const recovered: JournalEvent[] = [
  { version: 1, at, changeId: 'change-1', type: 'compensation_dispatched', stepId: 'reserve' },
  { version: 1, at, changeId: 'change-1', type: 'compensation_resolved', stepId: 'reserve' },
];
new FileJournal(path).appendBatch(recovered, { batchId: 'recovered' });

console.log('after replay:', new FileJournal(path).readAll());

function writeTornBatch(file: string, events: JournalEvent[]): void {
  const lines = [
    JSON.stringify({ meta: 'batch_begin', version: 1, batchId: 'torn', count: events.length }),
    ...events.map((event) => JSON.stringify(event)),
  ];
  // Deliberately no commit line.
  appendFileSync(file, `${lines.join('\n')}\n`);
}
