/**
 * Core data model: segment languages, parsed templates and analysis reports.
 */

/** Language of a single (already decoded) path segment. */
export type SegmentLanguage =
  | { kind: 'lit'; value: string }
  | { kind: 'int'; min: number; max: number }
  | { kind: 'chars'; chars: string; minLength: number; maxLength: number }
  | { kind: 'any' }
  | {
      kind: 'minus';
      base: SegmentLanguage;
      exclusions: readonly SegmentLanguage[];
    };

/** A parsed element of a template (one slash-separated unit, optional flag). */
export interface TemplateElement {
  optional: boolean;
  body:
    | { kind: 'lit'; value: string }
    | {
        kind: 'param';
        name: string;
        language: SegmentLanguage;
        paramKind: 'int' | 'chars';
      }
    | {
        kind: 'tail';
        name: string;
        language: SegmentLanguage;
      };
}

export interface ParsedTemplate {
  template: string;
  elements: TemplateElement[];
  /** Names appearing in the template, in declaration order. */
  paramNames: string[];
}

/**
 * Methods a rule handles. `any: true` means every HTTP method (the rule
 * declared no method constraint); otherwise `methods` is a normalized,
 * uppercase, sorted list.
 */
export interface MethodScope {
  any: boolean;
  methods: readonly string[];
}

/**
 * Half-open integer version interval `[from, to)`.
 * `from` may be -Infinity and `to` may be +Infinity (unbounded endpoints).
 */
export interface VersionScope {
  from: number;
  to: number;
}

/** Half-open integer version interval input; omitted endpoints are unbounded. */
export interface VersionRangeInput {
  from?: number;
  to?: number;
}

export interface RouteRuleInput {
  id: string;
  template: string;
  /** Higher value = higher priority. */
  priority: number;
  /**
   * HTTP method or methods this rule handles (case-insensitive, normalized to
   * uppercase). Omitted = every method.
   */
  method?: string | readonly string[];
  /**
   * Integer API versions this rule handles, as a half-open interval
   * `[from, to)`. Omitted = every version.
   */
  version?: VersionRangeInput;
}

export type ParamValue = string | number;
export type RouteParams = Record<string, ParamValue | string[]>;

/**
 * One concrete expansion of a template (optionals resolved).
 * `language[i]` corresponds to `binder[i]`; a binder of null means a literal.
 */
export interface RuleVariant {
  language: SegmentLanguage[];
  /** parameter name bound at this position, or null for a literal */
  binder: (string | null)[];
  /** tail parameter name when this expansion carries the tail */
  tailName: string | null;
  /** index of the first tail position (=== language.length when no tail) */
  tailStart: number;
}

export interface CompiledRule {
  id: string;
  template: string;
  priority: number;
  parsed: ParsedTemplate;
  variants: RuleVariant[];
  /** methods this rule handles; `any: true` when unconstrained */
  methods: MethodScope;
  /** half-open version interval `[version.from, version.to)` */
  version: VersionScope;
}

/** Scope of a concrete request: one method and one integer version. */
export interface RequestScope {
  method: string;
  version: number;
}

export interface BindingPair {
  name: string;
  valueA: string | number | string[];
  valueB: string | number | string[];
}

/** Same-priority overlap witness between two different rules. */
export interface ConflictReport {
  type: 'conflict';
  ruleA: string;
  ruleB: string;
  /** canonical path (leading slash, percent encoded) of a witness path */
  path: string;
  /** the request method that makes both rules active */
  method: string;
  /** the integer request version that makes both rules active */
  version: number;
  bindingsA: RouteParams;
  bindingsB: RouteParams;
}

/** One template binding the same concrete path in two different ways. */
export interface AmbiguityReport {
  type: 'ambiguity';
  ruleId: string;
  path: string;
  bindingA: RouteParams;
  bindingB: RouteParams;
  differences: BindingPair[];
}

export interface ShadowReport {
  type: 'shadow';
  /** rule that can never win a match */
  shadowedRule: string;
  /** higher-priority rules whose joint coverage hides it */
  coveringRules: string[];
  /**
   * a concrete request (method + version + path) inside the shadowed rule's
   * entire match range, plus the rule that actually takes it
   */
  witness: { method: string; version: number; path: string; hitRule: string };
}

export type CompileIssue = ConflictReport | AmbiguityReport | ShadowReport;

export interface CompileSuccess {
  ok: true;
  rules: CompiledRule[];
  /** fully hidden rules; compilation itself still succeeds */
  shadows: ShadowReport[];
}

export interface CompileFailure {
  ok: false;
  /** fatal issues (conflicts / ambiguities), deterministically ordered */
  issues: Exclude<CompileIssue, ShadowReport>[];
}

export type CompileResult = CompileSuccess | CompileFailure;

export interface MatchOptions {
  /** defaults to the router's default method ("GET") */
  method?: string;
  /** defaults to the router's default version */
  version?: number;
}

export interface MatchResult {
  ruleId: string;
  template: string;
  priority: number;
  params: RouteParams;
  method: string;
  /** the rule's own method when it differs from the requested one (HEAD->GET fallback) */
  matchedMethod: string;
  version: number;
  /**
   * Set when the requested method had no match at all and the same-version
   * GET rule answered instead (only for HEAD requests).
   */
  fallbackFrom: string | null;
}

export interface ReverseResult {
  ruleId: string;
  path: string;
  method: string;
  version: number;
  /**
   * When another rule takes the generated path, its identity is reported here
   * together with the bindings it observes.
   */
  interceptedBy: MatchResult | null;
  /**
   * Human-readable reason when the round trip did not land on the requested
   * rule, e.g. a higher-priority rule or the HEAD->GET fallback took it.
   */
  interceptionReason: string | null;
}
