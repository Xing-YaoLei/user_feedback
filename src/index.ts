/**
 * Route template compiler — public entry point.
 *
 * Typical flow:
 *
 *   const result = compileRules([
 *     { id: 'article', template: '/a/{id:int[1..99999]}', priority: 10 },
 *   ]);
 *   if (!result.ok) {
 *     // result.issues: conflicts / ambiguities with concrete witness paths
 *     throw new Error(JSON.stringify(result.issues, null, 2));
 *   }
 *   const router = createRouter(result.rules);
 *   router.match('/a/42');
 *   reverse(router, 'article', { id: 42 });
 *
 * Method/version scoping:
 *
 *   compileRules([
 *     { id: 'v1', template: '/a/{id:int}', priority: 10, method: 'GET',
 *       version: { from: 1, to: 2 } },
 *     { id: 'v2', template: '/a/{id:int}', priority: 10, method: 'GET',
 *       version: { from: 2, to: 3 } },
 *   ]);
 *   router.match('/a/42', { method: 'GET', version: 2 });
 *   reverse(router, 'v2', { id: 42 }, { method: 'GET', version: 2 });
 */
export { compileRules, buildVariants, analyzeShadow, analyzeRuleShadow, stableStringify } from './compiler.ts';
export { parseTemplate } from './parser.ts';
export { createRouter, matchPath, matchSegments } from './matcher.ts';
export type { CompiledRouter, MatchContext } from './matcher.ts';
export { reverse } from './reverse.ts';
export {
  decodePath,
  decodeSegment,
  encodePath,
  encodeSegment,
} from './encoding.ts';
export { intersectWitness, canonicalWitness, subtract, member, contains, ENUM_CAP } from './segments.ts';
export {
  ALL_VERSIONS,
  GET,
  HEAD,
  normalizeMethod,
  normalizeMethods,
  normalizeVersion,
  methodCovers,
  versionCovers,
  versionIntersection,
  representativeVersion,
  requestScope,
  ruleHandles,
  scopeFromInput,
} from './scope.ts';
export {
  RouteError,
  TemplateParseError,
  EncodingError,
  RouteValidationError,
  DecidabilityLimitError,
} from './errors.ts';
export type {
  AmbiguityReport,
  BindingPair,
  CompileIssue,
  CompiledRule,
  CompileFailure,
  CompileResult,
  CompileSuccess,
  ConflictReport,
  MatchOptions,
  MatchResult,
  MethodScope,
  ParamValue,
  ParsedTemplate,
  RequestScope,
  ReverseResult,
  RouteParams,
  RouteRuleInput,
  RuleVariant,
  SegmentLanguage,
  ShadowReport,
  TemplateElement,
  VersionRangeInput,
  VersionScope,
} from './types.ts';
