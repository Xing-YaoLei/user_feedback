/**
 * Canonical value comparison and instance-bound value identity.
 *
 * Two payloads are "the same value" iff their canonical encodings are equal.
 * The encoding is deterministic for a given value, injective across
 * distinguishable values, independent of property insertion order, and rejects
 * anything outside the supported domain. A lossy comparison would let a
 * Byzantine source produce payloads that compare equal while meaning different
 * things, so unsupported input is rejected instead of coerced.
 *
 * Supported domain: null, booleans, finite numbers (-0 normalised to 0),
 * bigints, strings, arrays (dense, no extra properties), plain objects (string
 * keys, data properties only), Date (valid). Functions, symbols, undefined,
 * NaN/Infinity, Map/Set/class instances and cyclic structures are rejected.
 *
 * Encoding cost is bounded: the encoder aborts as soon as the canonical text
 * exceeds the caller's limit, so a hostile payload cannot force unbounded work
 * before the kernel's message-size check.
 */

import { createHash } from "node:crypto";
import { instanceId } from "./protocol.ts";
import type { InstanceRef } from "./protocol.ts";

const MAX_VALUE_DEPTH = 64;

/** Upper bound used when a caller does not supply its own. */
export const HARD_CANONICAL_LIMIT = 16 * 1024 * 1024;

const VALUE_ID_PATTERN = /^[0-9a-f]{64}$/;

export class UnsupportedValueError extends Error {
  readonly path: string;
  readonly reason: string;

  constructor(path: string, reason: string) {
    super(`unsupported broadcast value at ${path || "<root>"}: ${reason}`);
    this.name = "UnsupportedValueError";
    this.path = path;
    this.reason = reason;
  }
}

/** Raised when the canonical encoding exceeds the caller's length budget. */
export class ValueTooLargeError extends UnsupportedValueError {
  constructor(limit: number) {
    super("", `canonical encoding exceeds ${limit} characters`);
    this.name = "ValueTooLargeError";
  }
}

class Encoder {
  readonly limit: number;
  readonly #parts: string[] = [];
  #length = 0;

  constructor(limit: number) {
    this.limit = limit;
  }

  put(text: string): void {
    this.#length += text.length;
    if (this.#length > this.limit) throw new ValueTooLargeError(this.limit);
    this.#parts.push(text);
  }

  finish(): string {
    return this.#parts.join("");
  }
}

function encode(
  value: unknown,
  path: string,
  depth: number,
  seen: Set<object>,
  out: Encoder,
): void {
  if (depth > MAX_VALUE_DEPTH) {
    throw new UnsupportedValueError(path, "payload nesting too deep");
  }
  if (value === null) {
    out.put("null");
    return;
  }
  switch (typeof value) {
    case "boolean":
      out.put(value ? "boolean:true" : "boolean:false");
      return;
    case "string":
      out.put(`string:${JSON.stringify(value)}`);
      return;
    case "number":
      if (!Number.isFinite(value)) {
        throw new UnsupportedValueError(path, `non-finite number ${String(value)}`);
      }
      out.put(`number:${Object.is(value, -0) ? "0" : String(value)}`);
      return;
    case "bigint":
      out.put(`bigint:${value.toString()}`);
      return;
    case "undefined":
      throw new UnsupportedValueError(path, "undefined");
    case "object":
      break;
    default:
      throw new UnsupportedValueError(path, `unsupported ${typeof value}`);
  }

  const obj = value as object;
  if (seen.has(obj)) throw new UnsupportedValueError(path, "cyclic payload");
  seen.add(obj);
  try {
    if (obj instanceof Date) {
      if (Number.isNaN(obj.getTime())) {
        throw new UnsupportedValueError(path, "invalid Date");
      }
      out.put(`date:${obj.toISOString()}`);
      return;
    }

    if (Array.isArray(obj)) {
      // Holes and extra non-index properties both break the key/length match;
      // either way the array is outside the value domain.
      if (Object.keys(obj).length !== obj.length) {
        throw new UnsupportedValueError(path, "sparse array or extra array property");
      }
      out.put("array:[");
      for (let i = 0; i < obj.length; i += 1) {
        if (i > 0) out.put(",");
        encode(obj[i], `${path}[${i}]`, depth + 1, seen, out);
      }
      out.put("]");
      return;
    }

    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      throw new UnsupportedValueError(
        path,
        `non-plain object ${Object.prototype.toString.call(obj)}`,
      );
    }
    if (Object.getOwnPropertySymbols(obj).length > 0) {
      throw new UnsupportedValueError(path, "symbol-keyed property");
    }

    const keys = Object.keys(obj).sort();
    if (Object.getOwnPropertyNames(obj).length !== keys.length) {
      throw new UnsupportedValueError(path, "non-enumerable property");
    }
    out.put("object:{");
    keys.forEach((key, index) => {
      const descriptor = Object.getOwnPropertyDescriptor(obj, key);
      if (descriptor === undefined || !("value" in descriptor)) {
        throw new UnsupportedValueError(`${path}.${key}`, "accessor property");
      }
      if (index > 0) out.put(",");
      out.put(`${JSON.stringify(key)}:`);
      encode(descriptor.value, `${path}.${key}`, depth + 1, seen, out);
    });
    out.put("}");
  } finally {
    seen.delete(obj);
  }
}

/**
 * Canonical encoding of a payload. Throws `ValueTooLargeError` once the text
 * exceeds `limit` characters, and `UnsupportedValueError` outside the domain.
 */
export function canonicalEncode(value: unknown, limit: number = HARD_CANONICAL_LIMIT): string {
  const out = new Encoder(limit);
  encode(value, "", 0, new Set<object>(), out);
  return out.finish();
}

/** Protocol-level payload equality. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return canonicalEncode(a) === canonicalEncode(b);
  } catch {
    return false;
  }
}

/**
 * Instance-bound value identity. Including the instance id means evidence for
 * value v in instance (A,0) can never be counted as evidence in (B,0), even
 * when the payload bytes are identical.
 */
export function valueIdFor(ref: InstanceRef, canonical: string): string {
  return createHash("sha256")
    .update(instanceId(ref))
    .update("\u0000")
    .update(canonical)
    .digest("hex");
}

export function isValueId(value: unknown): value is string {
  return typeof value === "string" && VALUE_ID_PATTERN.test(value);
}

/** UTF-8 byte length, used for the per-message size bound. */
export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
