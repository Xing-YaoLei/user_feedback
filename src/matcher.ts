/**
 * Runtime matching: decode the input path once and find the highest-priority
 * rule that is active for the requested method and version and whose
 * parameter language accepts every decoded segment.
 *
 * HEAD requests are handled especially: first look for an explicit HEAD rule
 * at the requested version that matches the path; if no HEAD rule matches at
 * that version, fall back to a GET rule at the same version.
 */
import { decodePath } from './encoding.ts';
import { GET, HEAD, methodCovers, requestScope, versionCovers } from './scope.ts';
import { member } from './segments.ts';
import type {
  CompiledRule,
  MatchOptions,
  MatchResult,
  RouteParams,
  RuleVariant,
} from './types.ts';

export interface CompiledRouter {
  rules: CompiledRule[];
  defaultMethod: string;
  defaultVersion: number;
  match(rawPath: string, options?: MatchOptions): MatchResult | null;
}

export interface MatchContext {
  method: string;
  version: number;
}

export function createRouter(
  rules: readonly CompiledRule[],
  defaults: { method?: string; version?: number } = {},
): CompiledRouter {
  // Defensive copy, already sorted by compiler (priority desc, id asc).
  const sorted = [...rules].sort(
    (a, b) => b.priority - a.priority || a.id.localeCompare(b.id),
  );
  const defaultMethod = (defaults.method ?? GET).toUpperCase();
  const defaultVersion = defaults.version ?? 0;
  return {
    rules: sorted,
    defaultMethod,
    defaultVersion,
    match(rawPath: string, options: MatchOptions = {}): MatchResult | null {
      return matchPath(sorted, rawPath, {
        method: options.method ?? defaultMethod,
        version: options.version ?? defaultVersion,
      });
    },
  };
}

/**
 * Path-only matching entry point. Uses the default scope (GET, version 0)
 * when no method/version is given, so existing pure-path callers keep their
 * behaviour.
 */
export function matchPath(
  rules: readonly CompiledRule[],
  rawPath: string,
  context: Partial<MatchContext> = {},
): MatchResult | null {
  const scope = requestScope(context.method, context.version, {
    method: GET,
    version: 0,
  });
  return matchSegments(rules, decodePath(rawPath), scope);
}

/**
 * Match an already-decoded segment list under a concrete request scope,
 * applying the HEAD -> same-version GET fallback.
 */
export function matchSegments(
  rules: readonly CompiledRule[],
  segments: readonly string[],
  context: MatchContext,
): MatchResult | null {
  const scope = requestScope(context.method, context.version, {
    method: GET,
    version: 0,
  });
  const own = matchScope(rules, segments, scope, scope.method);
  if (own !== null) return own;

  // HEAD: no explicit HEAD rule matched at this version, so look for GET.
  if (scope.method === HEAD) {
    const fallback = matchScope(rules, segments, scope, GET);
    if (fallback !== null) fallback.fallbackFrom = HEAD;
    return fallback;
  }
  return null;
}

/** Highest-priority rule matching `segments` under `scope` restricted to `method`. */
function matchScope(
  rules: readonly CompiledRule[],
  segments: readonly string[],
  scope: MatchContext,
  method: string,
): MatchResult | null {
  for (const rule of rules) {
    if (!methodCovers(rule.methods, method)) continue;
    if (!versionCovers(rule.version, scope.version)) continue;
    for (const variant of rule.variants) {
      const params = tryVariant(variant, segments);
      if (params !== null) {
        return {
          ruleId: rule.id,
          template: rule.template,
          priority: rule.priority,
          params,
          method: scope.method,
          matchedMethod: method,
          version: scope.version,
          fallbackFrom: null,
        };
      }
    }
  }
  return null;
}

function tryVariant(
  variant: RuleVariant,
  segments: readonly string[],
): RouteParams | null {
  const { language, binder, tailName, tailStart } = variant;

  if (tailName === null) {
    if (segments.length !== language.length) return null;
  } else if (segments.length < tailStart) {
    return null;
  }

  const params: RouteParams = {};
  for (let i = 0; i < language.length; i++) {
    if (tailName !== null && i === tailStart) {
      const tail = segments.slice(tailStart);
      // Tail positions all use the same (any) language; non-empty ensured
      // by decodePath. Keep segment boundaries intact.
      params[tailName] = tail;
      break;
    }
    const segment = segments[i];
    if (segment === undefined || !member(language[i], segment)) return null;
    const name = binder[i];
    if (name !== null) {
      params[name] = language[i].kind === 'int' ? Number(segment) : segment;
    }
  }
  return params;
}
