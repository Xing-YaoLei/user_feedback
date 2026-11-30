/**
 * Durable, append-only local journal.
 *
 * Every dispatch is written (and fsynced) *before* the adapter is invoked, so a
 * process that dies after the participant applied the effect but before the
 * local result was recorded still leaves a `*_dispatched` record behind. On
 * recovery that record is turned into an in-doubt operation, and the participant
 * is queried with the very same operation id.
 *
 * Records can be appended in two shapes:
 *
 *   - `append(event)` writes one version-1 event record (the original format).
 *   - `appendBatch(events)` writes several event records as one durable unit:
 *     a `batch_begin` marker, the events in order, and a `batch_commit` marker.
 *
 * Both shapes may be interleaved in one file. `readAll()` always returns the
 * flat, file-ordered event sequence, but a batch's events are only included
 * once its commit marker is present. A crash can leave a half-written batch
 * behind; its leading event records may each parse cleanly, yet they are not
 * part of the recovered history. A torn *tail* is ignored on read and truncated
 * before the next append, so writing resumes from the last complete boundary.
 * Corruption in the middle of the file (anything followed by more records) is
 * still reported as an error.
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  truncateSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

export type JournalEventType =
  | 'change_started'
  | 'cancel_accepted'
  | 'abort_recorded'
  | 'execute_dispatched'
  | 'execute_unresolved'
  | 'execute_resolved'
  | 'compensation_dispatched'
  | 'compensation_unresolved'
  | 'compensation_resolved'
  | 'compensation_retry_scheduled';

export interface JournalEvent {
  version: 1;
  at: string;
  changeId: string;
  type: JournalEventType;
  stepId?: string;
  data?: Record<string, unknown>;
}

/** A single event record, written by `append` or as part of a batch. */
export const BATCH_BEGIN = 'batch_begin';
export const BATCH_COMMIT = 'batch_commit';

export interface AppendBatchOptions {
  /** Stable id for the batch. Generated when omitted. */
  batchId?: string;
}

export interface Journal {
  /** Must be durable before the call returns. */
  append(event: JournalEvent): void;
  /**
   * Writes all events as one ordered, durable batch and returns its id.
   * On recovery the batch is either present in full (in order) or absent.
   * An empty batch writes nothing.
   */
  appendBatch(events: readonly JournalEvent[], options?: AppendBatchOptions): string;
  /** Flat, file-ordered event sequence; only committed batches are included. */
  readAll(): JournalEvent[];
}

export interface FileJournalOptions {
  /** Fsync every append. Defaults to true; only turn off for throw-away tests. */
  fsync?: boolean;
}

interface LineRecord {
  text: string;
  /** Byte offset of the first byte of this line. */
  start: number;
}

interface BatchBeginRecord {
  meta: typeof BATCH_BEGIN;
  version: 1;
  batchId: string;
  count: number;
}

interface BatchCommitRecord {
  meta: typeof BATCH_COMMIT;
  version: 1;
  batchId: string;
  count: number;
}

type BatchRecord =
  | { kind: 'begin'; batchId: string; count: number }
  | { kind: 'commit'; batchId: string; count: number };

interface ScanResult {
  events: JournalEvent[];
  /** Byte offset just past the last complete (committed) record. */
  committedBytes: number;
  /** True when the file ends with an incomplete record that may be discarded. */
  tornTail: boolean;
  /** True when a complete final record was not newline-terminated. */
  needsLeadingNewline: boolean;
}

export class FileJournal implements Journal {
  readonly path: string;
  private readonly doFsync: boolean;
  /**
   * Cached end of the last complete record. Recomputed after construction or
   * whenever the file size no longer matches (for example, after another
   * process appended records).
   */
  private boundary: { committedBytes: number; needsLeadingNewline: boolean } | null = null;

  constructor(path: string, options: FileJournalOptions = {}) {
    this.path = path;
    this.doFsync = options.fsync !== false;
    mkdirSync(dirname(path), { recursive: true });
  }

  append(event: JournalEvent): void {
    // `meta` marks batch bookkeeping records; an event carrying it could be
    // mistaken for one on recovery, so refuse it before touching the file.
    if (event !== null && typeof event === 'object' && 'meta' in event) {
      throw new Error('a journal event must not carry a meta field');
    }
    this.writeRecord(`${JSON.stringify(event)}\n`);
  }

  appendBatch(events: readonly JournalEvent[], options: AppendBatchOptions = {}): string {
    const batchId = options.batchId ?? randomUUID();
    if (events.length === 0) return batchId;

    const begin: BatchBeginRecord = {
      meta: BATCH_BEGIN,
      version: 1,
      batchId,
      count: events.length,
    };
    const commit: BatchCommitRecord = {
      meta: BATCH_COMMIT,
      version: 1,
      batchId,
      count: events.length,
    };

    const lines: string[] = [JSON.stringify(begin)];
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      try {
        validateEvent(event);
      } catch (error) {
        throw new Error(
          `invalid journal event ${index + 1} of batch ${batchId}: ${errorMessage(error)}`,
        );
      }
      // Serialize before touching the file: a bad event must not leave a
      // partial batch behind.
      lines.push(JSON.stringify(event));
    }
    lines.push(JSON.stringify(commit));

    // One write (looped until complete) and one fsync for the whole batch.
    this.writeRecord(`${lines.join('\n')}\n`);
    return batchId;
  }

  readAll(): JournalEvent[] {
    return scanJournal(this.path).events;
  }

  private writeRecord(text: string): void {
    const needsLeadingNewline = this.prepareAppend();
    const payload = needsLeadingNewline ? `\n${text}` : text;
    const bytes = Buffer.from(payload, 'utf8');
    const base = existsSync(this.path) ? statSync(this.path).size : 0;

    const fd = openSync(this.path, 'a');
    try {
      let written = 0;
      while (written < bytes.length) {
        const step = writeSync(fd, bytes, written, bytes.length - written);
        if (step <= 0) throw new Error(`could not write journal at ${this.path}`);
        written += step;
      }
      if (this.doFsync) fsyncSync(fd);
    } catch (error) {
      // The write may be torn; force a rescan before the next append.
      this.boundary = null;
      throw error;
    } finally {
      closeSync(fd);
    }

    this.boundary = { committedBytes: base + bytes.length, needsLeadingNewline: false };
  }

  /**
   * Makes sure the next record starts at the last complete boundary:
   * an incomplete trailing record is truncated away, while a complete final
   * record that lacks a newline gets one before the new record.
   */
  private prepareAppend(): boolean {
    const size = existsSync(this.path) ? statSync(this.path).size : 0;
    if (this.boundary !== null && this.boundary.committedBytes === size) {
      return this.boundary.needsLeadingNewline;
    }

    const scan = scanJournal(this.path);
    let committedBytes = scan.committedBytes;
    if (scan.tornTail) {
      if (committedBytes < size) truncateSync(this.path, committedBytes);
    } else {
      committedBytes = size;
    }

    this.boundary = {
      committedBytes,
      needsLeadingNewline: scan.tornTail ? false : scan.needsLeadingNewline,
    };
    return this.boundary.needsLeadingNewline;
  }
}

function scanJournal(path: string): ScanResult {
  if (!existsSync(path)) {
    return { events: [], committedBytes: 0, tornTail: false, needsLeadingNewline: false };
  }
  const buffer = readFileSync(path);
  if (buffer.length === 0) {
    return { events: [], committedBytes: 0, tornTail: false, needsLeadingNewline: false };
  }

  const lines = splitLines(buffer);
  const events: JournalEvent[] = [];
  let pending: { batchId: string; count: number; start: number; buffered: JournalEvent[] } | null =
    null;

  let lastContentIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].text.trim().length > 0) lastContentIndex = index;
  }
  const hasContentAfter = (index: number): boolean => index < lastContentIndex;

  const tornAt = (offset: number): ScanResult => ({
    events,
    committedBytes: offset,
    tornTail: true,
    needsLeadingNewline: false,
  });

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const raw = line.text.trim();
    if (raw.length === 0) continue;

    // A malformed line is tolerated only when it is the trailing tail of the
    // file (a torn write). Anything followed by more records is corruption.
    const recoverOrThrow = (message: string): ScanResult => {
      if (hasContentAfter(index)) {
        throw new Error(`corrupt journal at ${path} line ${index + 1}: ${message}`);
      }
      return tornAt(pending ? pending.start : line.start);
    };

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return recoverOrThrow(errorMessage(error));
    }

    let batchRecord: BatchRecord | null;
    try {
      batchRecord = parseBatchRecord(parsed);
    } catch (error) {
      return recoverOrThrow(errorMessage(error));
    }

    if (batchRecord !== null && batchRecord.kind === 'begin') {
      if (pending !== null) {
        // Another batch starts before this one committed, so this one was not
        // cut off at the end of the file: it is real corruption.
        throw new Error(
          `corrupt journal at ${path} line ${index + 1}: batch begin inside an uncommitted batch`,
        );
      }
      pending = {
        batchId: batchRecord.batchId,
        count: batchRecord.count,
        start: line.start,
        buffered: [],
      };
      continue;
    }

    if (batchRecord !== null && batchRecord.kind === 'commit') {
      if (pending === null) {
        throw new Error(
          `corrupt journal at ${path} line ${index + 1}: batch commit without batch begin`,
        );
      }
      if (pending.batchId !== batchRecord.batchId) {
        throw new Error(
          `corrupt journal at ${path} line ${index + 1}: batch commit does not match its begin`,
        );
      }
      if (
        batchRecord.count !== pending.count ||
        pending.buffered.length !== pending.count
      ) {
        throw new Error(
          `corrupt journal at ${path} line ${index + 1}: batch has ${pending.buffered.length} of ${pending.count} events`,
        );
      }
      events.push(...pending.buffered);
      pending = null;
      continue;
    }

    try {
      validateEvent(parsed as JournalEvent);
    } catch (error) {
      return recoverOrThrow(errorMessage(error));
    }

    if (pending !== null) {
      if (pending.buffered.length >= pending.count) {
        // The batch declared this many events and never committed, yet another
        // record follows it, so the file continued past the uncommitted batch.
        throw new Error(
          `corrupt journal at ${path} line ${index + 1}: batch has more events than it declared`,
        );
      }
      pending.buffered.push(parsed as JournalEvent);
    } else {
      events.push(parsed as JournalEvent);
    }
  }

  if (pending !== null) {
    // Every record of the batch was written but it was never committed, so the
    // whole batch is discarded, even though its event lines parse cleanly.
    return tornAt(pending.start);
  }

  return {
    events,
    committedBytes: buffer.length,
    tornTail: false,
    needsLeadingNewline: buffer[buffer.length - 1] !== 0x0a,
  };
}

function splitLines(buffer: Buffer): LineRecord[] {
  const lines: LineRecord[] = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0x0a) continue;
    lines.push({ text: buffer.toString('utf8', start, index), start });
    start = index + 1;
  }
  if (start < buffer.length) {
    lines.push({ text: buffer.toString('utf8', start, buffer.length), start });
  }
  return lines;
}

function parseBatchRecord(value: unknown): BatchRecord | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.meta !== BATCH_BEGIN && record.meta !== BATCH_COMMIT) return null;
  if (record.version !== 1) throw new Error('unsupported batch record version');
  if (typeof record.batchId !== 'string' || record.batchId.length === 0) {
    throw new Error('batch record has no batchId');
  }
  if (
    typeof record.count !== 'number' ||
    !Number.isInteger(record.count) ||
    record.count < 0
  ) {
    throw new Error('batch record has an invalid count');
  }
  return {
    kind: record.meta === BATCH_BEGIN ? 'begin' : 'commit',
    batchId: record.batchId,
    count: record.count,
  };
}

function validateEvent(event: JournalEvent): void {
  if (event === null || typeof event !== 'object') throw new Error('event is not an object');
  if (event.version !== 1) throw new Error('unsupported journal version');
  if ('meta' in (event as unknown as Record<string, unknown>)) {
    throw new Error('a journal event must not carry a meta field');
  }
  if (typeof event.changeId !== 'string' || event.changeId.length === 0) {
    throw new Error('event has no changeId');
  }
  if (typeof event.type !== 'string') throw new Error('event has no type');
  if (typeof event.at !== 'string') throw new Error('event has no timestamp');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
