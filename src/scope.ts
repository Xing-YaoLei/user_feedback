/**
 * Method and version scopes.
 *
 * A rule is active for a concrete request only when the request method is
 * handled by the rule and the request version lies inside the rule's half-open
 * integer interval `[from, to)`.
 *
 * Version endpoints are plain integers. `from` may be -Infinity and `to` may
 * be +Infinity (both represent "unbounded"), but every concrete request
 * version is a finite safe integer.
 */
import { TemplateParseError } from './errors.ts';
import type {
  MethodScope,
  RequestScope,
  RouteRuleInput,
  VersionRangeInput,
  VersionScope,
} from './types.ts';

/** Version interval covering every integer version. */
export const ALL_VERSIONS: VersionScope = { from: -Infinity, to: Infinity };

/** Methods considered by implicit HEAD -> GET fallback. */
export const GET = 'GET';
export const HEAD = 'HEAD';

/* ------------------------------------------------------------------ */
/* Normalization                                                       */
/* ------------------------------------------------------------------ */

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export function normalizeMethod(method: string): string {
  if (typeof method !== 'string' || method.length === 0) {
    throw new TemplateParseError(
      'HTTP method must be a non-empty string',
      'BAD_METHOD',
      'method',
    );
  }
  const upper = method.toUpperCase();
  if (!TOKEN.test(upper)) {
    throw new TemplateParseError(
      `HTTP method "${method}" contains illegal token characters`,
      'BAD_METHOD',
      `method "${method}"`,
    );
  }
  return upper;
}

export function normalizeMethods(
  method: string | readonly string[] | undefined,
): MethodScope {
  if (method === undefined) return { any: true, methods: [] };
  const raw = typeof method === 'string' ? [method] : [...method];
  if (raw.length === 0) {
    throw new TemplateParseError(
      'method list must not be empty (omit it to match every method)',
      'EMPTY_METHOD_LIST',
      'method',
    );
  }
  const methods = [...new Set(raw.map(normalizeMethod))].sort();
  return { any: false, methods };
}

/** True when `scope` handles `method` (already normalized uppercase). */
export function methodCovers(scope: MethodScope, method: string): boolean {
  return scope.any || scope.methods.includes(method);
}

export function normalizeVersion(
  version: VersionRangeInput | undefined,
  ruleId: string,
): VersionScope {
  if (version === undefined) return { ...ALL_VERSIONS };
  if (typeof version !== 'object' || version === null) {
    throw new TemplateParseError(
      'version range must be an object { from?, to? }',
      'BAD_VERSION_RANGE',
      `rule "${ruleId}"`,
    );
  }
  const from = version.from === undefined ? -Infinity : version.from;
  const to = version.to === undefined ? Infinity : version.to;
  if (from !== -Infinity && !Number.isSafeInteger(from)) {
    throw new TemplateParseError(
      'version range endpoint "from" must be a safe integer or -Infinity',
      'BAD_VERSION_ENDPOINT',
      `rule "${ruleId}"`,
    );
  }
  if (to !== Infinity && !Number.isSafeInteger(to)) {
    throw new TemplateParseError(
      'version range endpoint "to" must be a safe integer or +Infinity',
      'BAD_VERSION_ENDPOINT',
      `rule "${ruleId}"`,
    );
  }
  if (from >= to) {
    throw new TemplateParseError(
      `version range [${from}, ${to}) is empty (from must be < to)`,
      'EMPTY_VERSION_RANGE',
      `rule "${ruleId}"`,
    );
  }
  return { from, to };
}

/** True when `version` (finite integer) lies in the half-open interval. */
export function versionCovers(scope: VersionScope, version: number): boolean {
  return version >= scope.from && version < scope.to;
}

/**
 * A concrete version inside the intersection of two non-empty intervals,
 * or null when they are disjoint.
 */
export function versionIntersection(
  a: VersionScope,
  b: VersionScope,
): number | null {
  const from = Math.max(a.from, b.from);
  const to = Math.min(a.to, b.to);
  if (from >= to) return null;
  return representativeVersion(from, to);
}

/**
 * The smallest finite integer in `[from, to)`, or null when the interval
 * contains no safe integer.
 */
export function representativeVersion(from: number, to: number): number | null {
  let candidate: number;
  if (from === -Infinity) {
    // Use the smaller of 0 and to-1 so "all versions" resolves to 0 when
    // unbounded on both sides, otherwise just below the upper bound.
    candidate = to === Infinity ? 0 : Math.min(0, to - 1);
  } else {
    candidate = from;
  }
  if (!Number.isSafeInteger(candidate)) return null;
  if (candidate < from || candidate >= to) return null;
  return candidate;
}

/** Concrete request scope used for matching / reverse generation. */
export function requestScope(
  method: string | undefined,
  version: number | undefined,
  defaults: { method: string; version: number },
): RequestScope {
  const normalized = method === undefined ? defaults.method : normalizeMethod(method);
  const v = version === undefined ? defaults.version : version;
  if (!Number.isSafeInteger(v)) {
    throw new TemplateParseError(
      `request version must be a safe integer, got ${String(v)}`,
      'BAD_REQUEST_VERSION',
      'version',
    );
  }
  return { method: normalized, version: v };
}

/** True when the request scope activates the rule (method AND version). */
export function ruleHandles(
  rule: { methods: MethodScope; version: VersionScope },
  request: RequestScope,
): boolean {
  return (
    methodCovers(rule.methods, request.method) &&
    versionCovers(rule.version, request.version)
  );
}

/* ------------------------------------------------------------------ */
/* Input parsing helper                                                */
/* ------------------------------------------------------------------ */

export function scopeFromInput(input: RouteRuleInput): {
  methods: MethodScope;
  version: VersionScope;
} {
  return {
    methods: normalizeMethods(input.method),
    version: normalizeVersion(input.version, input.id),
  };
}
