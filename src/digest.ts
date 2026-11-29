import { createHash } from 'node:crypto';
import type { Payload } from './protocol.ts';

/**
 * Deterministic JSON serialisation used for payload fingerprints.
 *
 * Object keys are sorted recursively so two structurally equal payloads always
 * hash identically, regardless of insertion order.
 */
export function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('payload numbers must be finite');
    }
    return JSON.stringify(value);
  }
  if (type === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (type === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const item = record[key];
      if (item === undefined) {
        throw new TypeError(`payload contains undefined at key "${key}"`);
      }
      parts.push(`${JSON.stringify(key)}:${stableStringify(item)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError(`payload contains unsupported value of type ${type}`);
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Fingerprint of a payload; this is what a (view, seq) slot binds to. */
export function digestPayload(payload: Payload): string {
  return sha256(stableStringify({ tag: payload.tag, body: payload.body }));
}

/** Fingerprint of an ordered union of (seq, digest) rows. */
export function digestUnion(
  entries: readonly { readonly seq: number; readonly digest: string }[],
): string {
  return sha256(
    stableStringify(entries.map((entry) => [entry.seq, entry.digest])),
  );
}

/** Fingerprint of an ordered sequence of delivered (view, seq, digest) rows. */
export function digestDelivery(
  rows: readonly {
    readonly view: string;
    readonly seq: number;
    readonly digest: string;
  }[],
): string {
  return sha256(
    stableStringify(rows.map((row) => [row.view, row.seq, row.digest])),
  );
}
