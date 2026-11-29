/**
 * Compilation: variant expansion, in-template ambiguity detection,
 * same-priority conflict detection (method + version + path must all
 * intersect) and exact joint-shadow analysis over the *entire* match range
 * (methods x versions x paths).
 */
import { encodePath } from './encoding.ts';
import { matchSegments } from './matcher.ts';
import { parseTemplate } from './parser.ts';
import { GET, methodCovers, representativeVersion, scopeFromInput, versionCovers, versionIntersection } from './scope.ts';
import {
  ANY,
  canonicalWitness,
  enumerate,
  intersectWitness,
  isEmpty,
  member,
  subtract,
} from './segments.ts';
import type {
  AmbiguityReport,
  CompiledRule,
  CompileFailure,
  CompileResult,
  CompileSuccess,
  ConflictReport,
  MethodScope,
  RouteParams,
  RouteRuleInput,
  RuleVariant,
  SegmentLanguage,
  ShadowReport,
  TemplateElement,
  VersionScope,
} from './types.ts';

export interface ScopedShadowResult {
  shadowed: boolean;
  coveringRules: string[];
  witness: { method: string; version: number; path: string; hitRule: string | null };
}

/* ------------------------------------------------------------------ */
/* Variant expansion                                                   */
/* ------------------------------------------------------------------ */

export function buildVariants(elements: readonly TemplateElement[]): RuleVariant[] {
  const variants: RuleVariant[] = [];

  const rec = (
    idx: number,
    language: SegmentLanguage[],
    binder: (string | null)[],
    tailName: string | null,
    tailStart: number,
  ): void => {
    if (idx === elements.length) {
      variants.push({ language, binder, tailName, tailStart });
      return;
    }
    const el = elements[idx];

    if (el.optional) {
      // skip this optional segment
      rec(idx + 1, language, binder, tailName, tailStart);
    }
    if (el.body.kind === 'lit') {
      rec(
        idx + 1,
        [...language, { kind: 'lit', value: el.body.value }],
        [...binder, null],
        tailName,
        tailStart,
      );
    } else if (el.body.kind === 'param') {
      rec(
        idx + 1,
        [...language, el.body.language],
        [...binder, el.body.name],
        tailName,
        tailStart,
      );
    } else {
      // tail starts here; it is the final element
      const pos = language.length;
      rec(
        idx + 1,
        [...language, ANY],
        [...binder, el.body.name],
        el.body.name,
        pos,
      );
    }
  };

  rec(0, [], [], null, 0);
  return variants;
}

/* ------------------------------------------------------------------ */
/* Binding construction for concrete witness segments                  */
/* ------------------------------------------------------------------ */

function buildBindings(
  variant: RuleVariant,
  segments: readonly string[],
  namesOrder: readonly string[],
): RouteParams {
  const params: RouteParams = {};
  for (let i = 0; i < variant.language.length; i++) {
    const name = variant.binder[i];
    if (name === null) continue;
    if (variant.tailName !== null && i === variant.tailStart) {
      params[name] = segments.slice(variant.tailStart);
      break;
    }
    const lang = variant.language[i];
    params[name] = lang.kind === 'int' ? Number(segments[i]) : segments[i];
  }
  // Ensure deterministic key order in output.
  const sorted: RouteParams = {};
  for (const name of namesOrder) if (name in params) sorted[name] = params[name];
  return sorted;
}

/* ------------------------------------------------------------------ */
/* Ambiguity: one template binding the same concrete path two ways     */
/* ------------------------------------------------------------------ */

function detectAmbiguity(rule: CompiledRule): AmbiguityReport | null {
  const { variants, parsed } = rule;
  for (let i = 0; i < variants.length; i++) {
    for (let j = i + 1; j < variants.length; j++) {
      const witness = variantIntersectionWitness(variants[i], variants[j]);
      if (witness === null) continue;
      const bindingA = buildBindings(variants[i], witness, parsed.paramNames);
      const bindingB = buildBindings(variants[j], witness, parsed.paramNames);
      if (stableStringify(bindingA) === stableStringify(bindingB)) continue;
      return {
        type: 'ambiguity',
        ruleId: rule.id,
        path: encodePath(witness),
        bindingA,
        bindingB,
        differences: bindingDifferences(bindingA, bindingB, parsed.paramNames),
      };
    }
  }
  return null;
}

function bindingDifferences(
  a: RouteParams,
  b: RouteParams,
  order: readonly string[],
): AmbiguityReport['differences'] {
  const names = new Set([...Object.keys(a), ...Object.keys(b)]);
  const diffs: AmbiguityReport['differences'] = [];
  for (const name of order) {
    if (!names.has(name)) continue;
    if (stableStringify(a[name]) !== stableStringify(b[name])) {
      diffs.push({
        name,
        valueA: a[name] as string | number | string[],
        valueB: b[name] as string | number | string[],
      });
    }
  }
  return diffs;
}

/**
 * Concrete segment list belonging to both variant languages, or null.
 * Tail variants absorb extra positions; the shared witness is built from
 * the longest required prefix.
 */
function variantIntersectionWitness(
  a: RuleVariant,
  b: RuleVariant,
): string[] | null {
  const minLen = Math.max(a.language.length, b.language.length);
  const prefix: string[] = [];
  for (let i = 0; i < minLen; i++) {
    const langA = variantLangAt(a, i);
    const langB = variantLangAt(b, i);
    if (langA === null || langB === null) return null;
    const w = intersectWitness(langA, langB);
    if (w === null) return null;
    prefix.push(w);
  }
  return prefix;
}

function variantLangAt(v: RuleVariant, i: number): SegmentLanguage | null {
  if (i < v.language.length) return v.language[i];
  return v.tailName !== null ? ANY : null;
}

/* ------------------------------------------------------------------ */
/* Conflicts: same-priority rules with a jointly reachable request     */
/* ------------------------------------------------------------------ */

/**
 * A concrete method that both scopes accept, or null when they are disjoint.
 * Two unconstrained rules intersect on every method; GET is the canonical
 * witness.
 */
function methodIntersection(a: MethodScope, b: MethodScope): string | null {
  if (a.any && b.any) return GET;
  if (a.any) return b.methods[0] ?? null;
  if (b.any) return a.methods[0] ?? null;
  const common = a.methods.filter((m) => b.methods.includes(m));
  return common.length > 0 ? [...common].sort()[0] : null;
}

function detectConflict(a: CompiledRule, b: CompiledRule): ConflictReport | null {
  // Methods and versions must intersect, otherwise both rules can never be
  // active for one request and there is no conflict even on the same path.
  const method = methodIntersection(a.methods, b.methods);
  if (method === null) return null;
  const version = versionIntersection(a.version, b.version);
  if (version === null) return null;

  for (const va of a.variants) {
    for (const vb of b.variants) {
      const witness = variantIntersectionWitness(va, vb);
      if (witness === null) continue;
      return {
        type: 'conflict',
        ruleA: a.id,
        ruleB: b.id,
        path: encodePath(witness),
        method,
        version,
        bindingsA: buildBindings(va, witness, a.parsed.paramNames),
        bindingsB: buildBindings(vb, witness, b.parsed.paramNames),
      };
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Shadow analysis: exact joint coverage of the whole match range      */
/* ------------------------------------------------------------------ */

interface Cylinder {
  ruleId: string;
  priority: number;
  variant: RuleVariant;
}

/** Does the variant accept a concrete path of exactly `length` segments? */
function variantAcceptsLength(v: RuleVariant, length: number): boolean {
  return v.tailName !== null ? v.tailStart <= length : v.language.length === length;
}

/**
 * Concrete lengths that exhaust a target rule's path language, keyed by the
 * cylinders that might participate.
 *
 * Fixed-length variants contribute their length. When every cylinder is a
 * tail, any target tail length is covered iff the shortest one is, so the
 * tail's shortest length suffices. Otherwise lengths run from the tail's
 * shortest length through `maxFixedCylinderLength` (beyond that only tails
 * can cover, which the sample at maxFixed+1 already exposes).
 */
function targetCandidateLengths(
  target: CompiledRule,
  cylinders: readonly Cylinder[],
): number[] {
  let maxFixed = -1;
  let anyTail = false;
  for (const c of cylinders) {
    if (c.variant.tailName === null) {
      maxFixed = Math.max(maxFixed, c.variant.language.length);
    } else {
      anyTail = true;
    }
  }
  const lengths = new Set<number>();
  for (const v of target.variants) {
    if (v.tailName !== null) {
      lengths.add(v.tailStart);
      if (!anyTail || maxFixed >= 0) {
        const upper = Math.max(maxFixed + 1, v.tailStart + 1);
        for (let L = v.tailStart; L <= upper; L++) lengths.add(L);
      }
    } else {
      lengths.add(v.language.length);
    }
  }
  return [...lengths].sort((x, y) => x - y);
}

interface PathCoverage {
  covered: boolean;
  uncoveredSegments: string[];
}

/** Exact path-language coverage of `target` by the given higher cylinders. */
function coverageOfTarget(target: CompiledRule, cylinders: readonly Cylinder[]): PathCoverage {
  for (const L of targetCandidateLengths(target, cylinders)) {
    const entries = target.variants.filter((v) => variantAcceptsLength(v, L));
    for (const variant of entries) {
      const targetLangs: SegmentLanguage[] = [];
      for (let i = 0; i < L; i++) {
        targetLangs.push(i < variant.language.length ? variant.language[i] : ANY);
      }
      const result = coverAt(targetLangs, 0, cylinders, []);
      if (!result.covered) {
        return { covered: false, uncoveredSegments: result.uncoveredSegments };
      }
    }
  }
  return { covered: true, uncoveredSegments: [] };
}

/**
 * Higher rules that match at least one path of the target's language.
 *
 * A rule with no such path is unrelated to the target and must not appear in
 * `coveringRules`. Intersection is decided position-wise per concrete length,
 * so it is exact for tails and optional expansions alike.
 */
function intersectingCoverers(
  target: CompiledRule,
  cylinders: readonly Cylinder[],
): string[] {
  const relevant = new Set<string>();
  const allLengths = new Set<number>();
  for (const c of cylinders) {
    if (c.variant.tailName === null) allLengths.add(c.variant.language.length);
    else allLengths.add(c.variant.tailStart);
  }
  for (const L of targetCandidateLengths(target, cylinders)) {
    allLengths.add(L);
  }
  const maxLength = Math.max(0, ...allLengths) + 1;

  for (let L = 0; L <= maxLength; L++) {
    for (const tv of target.variants) {
      if (!variantAcceptsLength(tv, L)) continue;
      const targetLangs: SegmentLanguage[] = [];
      for (let i = 0; i < L; i++) {
        targetLangs.push(i < tv.language.length ? tv.language[i] : ANY);
      }
      for (const c of cylinders) {
        if (!variantAcceptsLength(c.variant, L)) continue;
        let compatible = true;
        for (let i = 0; i < L; i++) {
          const lang = i < c.variant.language.length ? c.variant.language[i] : ANY;
          if (intersectWitness(lang, targetLangs[i]) === null) {
            compatible = false;
            break;
          }
        }
        if (compatible) relevant.add(c.ruleId);
      }
    }
  }
  return [...relevant].sort();
}

/**
 * Is every path of `target` matched by at least one `higher` cylinder?
 * Returns witness info either way. This is the legacy path-only view; see
 * `analyzeRuleShadow` for the method/version-aware analysis.
 */
export function analyzeShadow(
  target: CompiledRule,
  higher: readonly CompiledRule[],
): { shadowed: boolean; coveringRules: string[]; witnessPath: string; hitRule: string | null } {
  const cylinders: Cylinder[] = higher.flatMap((r) =>
    r.variants.map((variant) => ({ ruleId: r.id, priority: r.priority, variant })),
  );
  const coverage = coverageOfTarget(target, cylinders);
  if (!coverage.covered) {
    return {
      shadowed: false,
      coveringRules: [],
      witnessPath: encodePath(coverage.uncoveredSegments),
      hitRule: null,
    };
  }
  const segments = canonicalTargetSegments(target);
  return {
    shadowed: true,
    coveringRules: intersectingCoverers(target, cylinders),
    witnessPath: encodePath(segments),
    hitRule: winnerForSegments(cylinders, segments),
  };
}

/**
 * Method/version-aware shadow analysis.
 *
 * The target's match range is the product of its method scope, its half-open
 * version interval and its path language. It is shadowed only when every
 * combination is matched by some strictly higher-priority rule.
 */
export function analyzeRuleShadow(
  target: CompiledRule,
  higher: readonly CompiledRule[],
): ScopedShadowResult {
  const sortedHigher = [...higher].sort(
    (a, b) => b.priority - a.priority || a.id.localeCompare(b.id),
  );
  const cells = versionCells(target.version, sortedHigher.map((r) => r.version));
  // Method symbols: one per concrete method, or a single "any" marker.
  const methodSymbols: Array<string | null> = target.methods.any
    ? [null]
    : [...target.methods.methods];
  const covering = new Set<string>();
  let witness: ScopedShadowResult['witness'] | null = null;

  for (const cell of cells) {
    for (const symbol of methodSymbols) {
      const eligible = sortedHigher.filter(
        (r) => versionCovers(r.version, cell.representative) && methodEligible(r.methods, symbol),
      );
      const cylinders: Cylinder[] = eligible.flatMap((r) =>
        r.variants.map((variant) => ({ ruleId: r.id, priority: r.priority, variant })),
      );
      const coverage = coverageOfTarget(target, cylinders);
      if (!coverage.covered) {
        return {
          shadowed: false,
          coveringRules: [],
          witness: {
            method: symbol ?? GET,
            version: cell.representative,
            path: encodePath(coverage.uncoveredSegments),
            hitRule: null,
          },
        };
      }
      for (const id of intersectingCoverers(target, cylinders)) covering.add(id);
      if (witness === null) {
        const method = symbol ?? GET;
        const segments = canonicalTargetSegments(target);
        const hit = matchSegments(sortedHigher, segments, {
          method,
          version: cell.representative,
        });
        witness = {
          method,
          version: cell.representative,
          path: encodePath(segments),
          hitRule: hit?.ruleId ?? null,
        };
      }
    }
  }

  return {
    shadowed: witness !== null,
    coveringRules: [...covering].sort(),
    witness: witness ?? { method: GET, version: 0, path: '/', hitRule: null },
  };
}

/**
 * Can a rule with the given method scope contribute coverage for a request
 * whose explicit method is `symbol` (null = any method)?
 *
 * For an "any method" target the method universe is infinite, so only an
 * unconstrained higher rule can cover it. A HEAD request is resolved against
 * rules that actually handle HEAD; GET rules only answer it through the
 * fallback when no HEAD rule matches, and a shadowed target of its own would
 * still be an explicit match, so GET does not shadow HEAD here.
 */
function methodEligible(scope: MethodScope, symbol: string | null): boolean {
  if (symbol === null) return scope.any;
  return methodCovers(scope, symbol);
}

interface VersionCell {
  representative: number;
}

/**
 * Partition the target's version interval at every higher-rule endpoint so
 * that, inside one cell, the set of active higher rules is constant. A
 * representative integer per cell is enough to decide coverage.
 */
function versionCells(target: VersionScope, others: readonly VersionScope[]): VersionCell[] {
  const cuts: number[] = [];
  const addCut = (v: number): void => {
    if (Number.isFinite(v) && v > target.from && v < target.to) cuts.push(v);
  };
  for (const o of others) {
    addCut(o.from);
    addCut(o.to);
  }
  const sorted = [...new Set(cuts)].sort((a, b) => a - b);

  const boundaries: number[] = [];
  let start = target.from;
  for (const cut of sorted) {
    boundaries.push(start);
    start = cut;
  }
  boundaries.push(start);

  const cells: VersionCell[] = [];
  for (let i = 0; i < boundaries.length; i++) {
    const from = boundaries[i];
    const to = i + 1 < boundaries.length ? boundaries[i + 1] : target.to;
    const rep = representativeVersion(from, to);
    if (rep !== null) cells.push({ representative: rep });
  }
  return cells;
}

/* ------------------------------------------------------------------ */
/* Path coverage core                                                  */
/* ------------------------------------------------------------------ */

interface CoverResult {
  covered: boolean;
  uncoveredSegments: string[];
}

function coverAt(
  targetLangs: SegmentLanguage[],
  pos: number,
  cylinders: readonly Cylinder[],
  prefix: string[],
): CoverResult {
  if (pos === targetLangs.length) {
    if (targetLangs.length > 0) return { covered: true, uncoveredSegments: prefix };
    // The empty path is matched only by a zero-length variant or a tail that
    // starts at position 0.
    const emptyCovers = cylinders.filter((c) => variantAcceptsLength(c.variant, 0));
    if (emptyCovers.length > 0) return { covered: true, uncoveredSegments: prefix };
    return { covered: false, uncoveredSegments: [] };
  }

  const active = cylinders.filter(
    (c) =>
      pos < c.variant.language.length &&
      intersectWitness(c.variant.language[pos], targetLangs[pos]) !== null,
  );
  if (active.length === 0) {
    return {
      covered: false,
      uncoveredSegments: [...prefix, canonicalWitness(targetLangs[pos])],
    };
  }

  // A tail cylinder whose tail begins here absorbs every remaining segment.
  const absorbing = active.find(
    (c) => c.variant.tailName !== null && pos + 1 === c.variant.language.length,
  );
  if (absorbing) return { covered: true, uncoveredSegments: prefix };

  // Exact partition: any surviving residual is an immediately uncovered path.
  let pieces: SegmentLanguage[] = [targetLangs[pos]];
  for (const c of active) {
    const next: SegmentLanguage[] = [];
    for (const piece of pieces) next.push(...subtract(piece, c.variant.language[pos]));
    pieces = next.filter((p) => !isEmpty(p));
  }
  if (pieces.length > 0) {
    return {
      covered: false,
      uncoveredSegments: [...prefix, canonicalWitness(pieces[0])],
    };
  }

  return coverContinuations(targetLangs, pos, active, prefix);
}

function coverContinuations(
  targetLangs: SegmentLanguage[],
  pos: number,
  active: readonly Cylinder[],
  prefix: string[],
): CoverResult {
  for (const segment of concreteElements(targetLangs[pos])) {
    const matching = active.filter((c) => member(c.variant.language[pos], segment));

    if (pos + 1 === targetLangs.length) {
      // Last position: only cylinders that accept this exact path length
      // (fixed length equal to the target, or an absorbing tail) cover it.
      if (matching.some((c) => variantAcceptsLength(c.variant, targetLangs.length))) continue;
      return {
        covered: false,
        uncoveredSegments: [...prefix, segment],
      };
    }

    const absorbing = matching.find(
      (c) => c.variant.tailName !== null && pos + 1 === c.variant.language.length,
    );
    if (absorbing) continue;
    const continued = matching.filter((c) => pos + 1 < c.variant.language.length);
    const rec = coverAt(targetLangs, pos + 1, continued, [...prefix, segment]);
    if (!rec.covered) return rec;
  }
  return { covered: true, uncoveredSegments: prefix };
}

function concreteElements(lang: SegmentLanguage): string[] {
  switch (lang.kind) {
    case 'lit':
      return [lang.value];
    case 'any':
      return ['a'];
    case 'minus': {
      const out: string[] = [];
      for (const s of concreteElements(lang.base)) {
        if (!lang.exclusions.some((e) => member(e, s))) out.push(s);
      }
      return out;
    }
    default:
      return [...enumerate(lang)];
  }
}

/* ------------------------------------------------------------------ */
/* Witness helpers                                                     */
/* ------------------------------------------------------------------ */

/** Canonical path through the shortest target expansion. */
function canonicalTargetSegments(target: CompiledRule): string[] {
  const variants = [...target.variants].sort(
    (a, b) => a.language.length - b.language.length,
  );
  const v = variants[0];
  return v.language.map((lang) => canonicalWitness(lang));
}

/** Highest-priority cylinder matching an already-decoded path. */
function winnerForSegments(cylinders: readonly Cylinder[], segments: readonly string[]): string | null {
  const ordered = [...cylinders].sort(
    (a, b) => b.priority - a.priority || a.ruleId.localeCompare(b.ruleId),
  );
  for (const c of ordered) {
    if (!variantAcceptsLength(c.variant, segments.length)) continue;
    if (variantMatchesSegments(c.variant, segments)) return c.ruleId;
  }
  return null;
}

function variantMatchesSegments(v: RuleVariant, segments: readonly string[]): boolean {
  if (!variantAcceptsLength(v, segments.length)) return false;
  for (let i = 0; i < segments.length; i++) {
    const lang = i < v.language.length ? v.language[i] : ANY;
    if (!member(lang, segments[i])) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Compile entry point                                                 */
/* ------------------------------------------------------------------ */

export function compileRules(input: readonly RouteRuleInput[]): CompileResult {
  const ids = new Set<string>();
  const rules: CompiledRule[] = input.map((r) => {
    if (ids.has(r.id)) {
      throw new Error(`duplicate route id "${r.id}"`);
    }
    ids.add(r.id);
    if (!Number.isSafeInteger(r.priority)) {
      throw new Error(`priority of rule "${r.id}" must be a safe integer`);
    }
    const parsed = parseTemplate(r.template);
    const scope = scopeFromInput(r);
    return {
      id: r.id,
      template: r.template,
      priority: r.priority,
      parsed,
      variants: buildVariants(parsed.elements),
      methods: scope.methods,
      version: scope.version,
    };
  });

  const fatal: Array<ConflictReport | AmbiguityReport> = [];

  // 1. In-template ambiguities (order independent: iterate sorted ids).
  const byId = [...rules].sort((a, b) => a.id.localeCompare(b.id));
  for (const rule of byId) {
    const ambiguity = detectAmbiguity(rule);
    if (ambiguity) fatal.push(ambiguity);
  }

  // 2. Same-priority conflicts (method, version and path must all intersect).
  const priorityGroups = new Map<number, CompiledRule[]>();
  for (const rule of byId) {
    const group = priorityGroups.get(rule.priority) ?? [];
    group.push(rule);
    priorityGroups.set(rule.priority, group);
  }
  for (const group of priorityGroups.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const conflict = detectConflict(group[i], group[j]);
        if (conflict) fatal.push(conflict);
      }
    }
  }

  if (fatal.length > 0) {
    const failure: CompileFailure = {
      ok: false,
      issues: fatal.sort(compareIssues),
    };
    return failure;
  }

  // 3. Shadow analysis against strictly higher priorities.
  const sorted = [...rules].sort(
    (a, b) => b.priority - a.priority || a.id.localeCompare(b.id),
  );
  const shadows: ShadowReport[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const higher = sorted.slice(0, i);
    if (higher.length === 0) continue;
    const result = analyzeRuleShadow(sorted[i], higher);
    if (result.shadowed && result.witness.hitRule !== null) {
      shadows.push({
        type: 'shadow',
        shadowedRule: sorted[i].id,
        coveringRules: result.coveringRules,
        witness: {
          method: result.witness.method,
          version: result.witness.version,
          path: result.witness.path,
          hitRule: result.witness.hitRule,
        },
      });
    }
  }

  const success: CompileSuccess = {
    ok: true,
    rules: sorted,
    shadows: shadows.sort((a, b) => a.shadowedRule.localeCompare(b.shadowedRule)),
  };
  return success;
}

function compareIssues(
  a: ConflictReport | AmbiguityReport,
  b: ConflictReport | AmbiguityReport,
): number {
  const ka = a.type === 'conflict' ? `${a.ruleA}|${a.ruleB}` : a.ruleId;
  const kb = b.type === 'conflict' ? `${b.ruleA}|${b.ruleB}` : b.ruleId;
  if (ka !== kb) return ka.localeCompare(kb);
  return a.path.localeCompare(b.path);
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortDeep((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}
