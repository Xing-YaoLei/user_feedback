import { createHash } from 'node:crypto';
import type {
  DeadLetterTransferRequest,
  DeadLetterReasonInput,
  HistorySummaryEntry,
  NormalizedTarget,
  ReasonRecord,
  TransferTargetInput,
} from './types.ts';

export class DeadLetterError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'DeadLetterError';
    this.code = code;
    this.status = status;
  }
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortValue(v);
    }
    return out;
  }
  return value;
}

export function sha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

export function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DeadLetterError('invalid-request', `${field} must be a non-empty string`);
  }
  return value;
}

function normalizeTtl(ttlMs: number | null | undefined, field: string): number | null {
  if (ttlMs === null || ttlMs === undefined) return null;
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new DeadLetterError('invalid-request', `${field} must be a positive finite number when provided`);
  }
  return ttlMs;
}

export function normalizeReason(reason: DeadLetterReasonInput): {
  kind: 'explicit-rejection' | 'expired';
  detail?: string;
  originalTtlMs: number | null;
} {
  if (!reason || typeof reason !== 'object') {
    throw new DeadLetterError('invalid-request', 'reason is required');
  }
  if (reason.kind !== 'explicit-rejection' && reason.kind !== 'expired') {
    throw new DeadLetterError(
      'invalid-request',
      "reason.kind must be 'explicit-rejection' or 'expired'",
    );
  }
  const detail = reason.detail === undefined ? undefined : assertNonEmptyString(reason.detail, 'reason.detail');
  if (reason.kind === 'expired') {
    return {
      kind: reason.kind,
      detail,
      originalTtlMs: normalizeTtl(reason.originalTtlMs, 'reason.originalTtlMs'),
    };
  }
  return { kind: reason.kind, detail, originalTtlMs: null };
}

export function normalizeTargets(targets: readonly TransferTargetInput[]): NormalizedTarget[] {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new DeadLetterError('invalid-request', 'targets must be a non-empty array');
  }
  const out: NormalizedTarget[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < targets.length; i += 1) {
    const raw = targets[i];
    let queue: string;
    let expirationTtlMs: number | null;
    if (typeof raw === 'string') {
      queue = assertNonEmptyString(raw, `targets[${i}]`);
      expirationTtlMs = null;
    } else if (raw && typeof raw === 'object') {
      queue = assertNonEmptyString(raw.queue, `targets[${i}].queue`);
      expirationTtlMs = normalizeTtl(raw.expirationTtlMs, `targets[${i}].expirationTtlMs`);
    } else {
      throw new DeadLetterError('invalid-request', `targets[${i}] must be a string or an object`);
    }
    if (seen.has(queue)) continue;
    seen.add(queue);
    out.push({ queue, expirationTtlMs });
  }
  return out;
}

export interface NormalizedOperation {
  operationId: string;
  branchId: string;
  queue: string;
  reasonKind: 'explicit-rejection' | 'expired';
  reasonDetail?: string;
  originalTtlMs: number | null;
  targets: NormalizedTarget[];
  byteBudget: number;
  fingerprint: string;
}

export function normalizeRequest(request: DeadLetterTransferRequest): NormalizedOperation {
  if (!request || typeof request !== 'object') {
    throw new DeadLetterError('invalid-request', 'request is required');
  }
  const operationId = assertNonEmptyString(request.operationId, 'operationId');
  const branchId = assertNonEmptyString(request.branchId, 'branchId');
  const queue = assertNonEmptyString(request.queue, 'queue');
  const reason = normalizeReason(request.reason);
  const targets = normalizeTargets(request.targets);
  if (
    typeof request.byteBudget !== 'number' ||
    !Number.isInteger(request.byteBudget) ||
    request.byteBudget <= 0
  ) {
    throw new DeadLetterError('invalid-request', 'byteBudget must be a positive integer');
  }
  const fingerprint = sha256(
    stableStringify({
      operationId,
      branchId,
      queue,
      reasonKind: reason.kind,
      reasonDetail: reason.detail ?? null,
      originalTtlMs: reason.originalTtlMs,
      targets,
      byteBudget: request.byteBudget,
    }),
  );
  return {
    operationId,
    branchId,
    queue,
    reasonKind: reason.kind,
    reasonDetail: reason.detail,
    originalTtlMs: reason.originalTtlMs,
    targets,
    byteBudget: request.byteBudget,
    fingerprint,
  };
}

export function makeReasonRecord(
  op: Pick<NormalizedOperation, 'reasonKind' | 'reasonDetail' | 'originalTtlMs'>,
  at: string,
  ttlRemoved: boolean,
): ReasonRecord {
  const record: ReasonRecord = {
    kind: op.reasonKind,
    at,
    originalTtlMs: op.originalTtlMs,
    ttlRemoved,
  };
  if (op.reasonDetail !== undefined) record.detail = op.reasonDetail;
  return record;
}

/**
 * Bump the entry for queue+reason and move it to the front. This is a compressed summary that
 * never replaces the real path.
 */
export function bumpSummary(
  summary: readonly HistorySummaryEntry[],
  queue: string,
  reasonKind: 'explicit-rejection' | 'expired',
  at: string,
): HistorySummaryEntry[] {
  const rest = summary.filter((e) => !(e.queue === queue && e.reasonKind === reasonKind));
  const prior = summary.find((e) => e.queue === queue && e.reasonKind === reasonKind);
  const next: HistorySummaryEntry = {
    queue,
    reasonKind,
    count: (prior ? prior.count : 0) + 1,
    lastAt: at,
  };
  return [next, ...rest];
}

export function cloneSummary(summary: readonly HistorySummaryEntry[]): HistorySummaryEntry[] {
  return summary.map((e) => ({ ...e }));
}
