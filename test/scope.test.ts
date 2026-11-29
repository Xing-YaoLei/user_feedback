import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  compileRules,
  createRouter,
  reverse,
  analyzeRuleShadow,
  normalizeMethods,
  normalizeVersion,
  versionIntersection,
  RouteValidationError,
  TemplateParseError,
} from '../src/index.ts';
import type { CompiledRule, RouteRuleInput } from '../src/index.ts';

/* ----------------------------- helpers ----------------------------- */

function compiled(input: readonly RouteRuleInput[]) {
  const result = compileRules(input);
  if (!result.ok) throw new Error(JSON.stringify(result.issues, null, 2));
  return result;
}

function ruleById(rules: readonly CompiledRule[], id: string): CompiledRule {
  const rule = rules.find((r) => r.id === id);
  if (rule === undefined) throw new Error(`missing rule ${id}`);
  return rule;
}

/* ----------------------- scope model / parsing ---------------------- */

describe('method and version scope normalization', () => {
  it('normalizes methods to uppercase, deduplicated and sorted', () => {
    assert.deepEqual(normalizeMethods('get'), { any: false, methods: ['GET'] });
    assert.deepEqual(normalizeMethods(['Post', 'get', 'GET']), {
      any: false,
      methods: ['GET', 'POST'],
    });
    assert.deepEqual(normalizeMethods(undefined), { any: true, methods: [] });
  });

  it('keeps omitted version endpoints unbounded', () => {
    assert.deepEqual(normalizeVersion(undefined, 'r'), { from: -Infinity, to: Infinity });
    assert.deepEqual(normalizeVersion({ from: 1 }, 'r'), { from: 1, to: Infinity });
    assert.deepEqual(normalizeVersion({ to: 3 }, 'r'), { from: -Infinity, to: 3 });
    assert.deepEqual(normalizeVersion({ from: 1, to: 3 }, 'r'), { from: 1, to: 3 });
  });

  it('rejects malformed scopes with locatable errors', () => {
    assert.throws(
      () => compileRules([{ id: 'a', template: '/a', priority: 1, method: [] }]),
      (e: unknown) => e instanceof TemplateParseError && e.code === 'EMPTY_METHOD_LIST',
    );
    assert.throws(
      () => compileRules([{ id: 'a', template: '/a', priority: 1, version: { from: 5, to: 5 } }]),
      (e: unknown) => e instanceof TemplateParseError && e.code === 'EMPTY_VERSION_RANGE',
    );
    assert.throws(
      () => compileRules([{ id: 'a', template: '/a', priority: 1, version: { from: 5, to: 2 } }]),
      (e: unknown) => e instanceof TemplateParseError && e.code === 'EMPTY_VERSION_RANGE',
    );
    assert.throws(
      () =>
        compileRules([
          { id: 'a', template: '/a', priority: 1, version: { from: 1.5 as unknown as number, to: 3 } },
        ]),
      (e: unknown) => e instanceof TemplateParseError && e.code === 'BAD_VERSION_ENDPOINT',
    );
    assert.throws(
      () => compileRules([{ id: 'a', template: '/a', priority: 1, method: 'BAD METHOD' }]),
      (e: unknown) => e instanceof TemplateParseError && e.code === 'BAD_METHOD',
    );
  });

  it('computes the integer representative of touching version intervals', () => {
    // [1,2) and [2,3) touch at 2 but do not overlap: 2 belongs to the second.
    assert.equal(versionIntersection({ from: 1, to: 2 }, { from: 2, to: 3 }), null);
    // [1,3) and [2,4) overlap on [2,3), representative 2.
    assert.equal(versionIntersection({ from: 1, to: 3 }, { from: 2, to: 4 }), 2);
  });
});

/* -------------------- boundary-touching versions ------------------- */

describe('adjacent version intervals of the same path template', () => {
  const ruleSet: RouteRuleInput[] = [
    { id: 'v1', template: '/a/{id:int[0..999]}', priority: 10, method: 'GET', version: { from: 1, to: 2 } },
    { id: 'v2', template: '/a/{id:int[0..999]}', priority: 10, method: 'GET', version: { from: 2, to: 3 } },
  ];

  it('accepts touching intervals at the same priority without a conflict', () => {
    const result = compiled(ruleSet);
    assert.deepEqual(result.shadows, []);
  });

  it('routes each boundary version to its own handler', () => {
    const router = createRouter(compiled(ruleSet).rules);
    assert.equal(router.match('/a/7', { version: 1 })?.ruleId, 'v1');
    assert.equal(router.match('/a/7', { version: 2 })?.ruleId, 'v2');
    assert.equal(router.match('/a/7', { version: 3 }), null);
    assert.equal(router.match('/a/7', { version: 0 }), null);
  });

  it('treats intervals that overlap by one version as a conflict with evidence', () => {
    const result = compileRules([
      { id: 'x', template: '/b/{n:int[0..9]}', priority: 5, version: { from: 1, to: 3 } },
      { id: 'y', template: '/b/{m:int[0..9]}', priority: 5, version: { from: 2, to: 4 } },
    ]);
    assert.equal(result.ok, false);
    if (result.ok) throw new Error('expected failure');
    const issue = result.issues[0];
    assert.equal(issue.type, 'conflict');
    if (issue.type !== 'conflict') throw new Error('bad issue');
    // Overlap is [2,3); the reported representative is playable: version 2.
    assert.equal(issue.version, 2);
    assert.equal(issue.method, 'GET');
    assert.equal(issue.path, '/b/0');
    assert.deepEqual(issue.bindingsA, { n: 0 });
    assert.deepEqual(issue.bindingsB, { m: 0 });
    // The evidence is replayable: compiling each rule alone and matching the
    // witness under the reported method/version lands on that rule.
    const aloneX = compiled([
      { id: 'x', template: '/b/{n:int[0..9]}', priority: 5, version: { from: 1, to: 3 } },
    ]);
    const aloneY = compiled([
      { id: 'y', template: '/b/{m:int[0..9]}', priority: 5, version: { from: 2, to: 4 } },
    ]);
    assert.equal(
      createRouter(aloneX.rules).match(issue.path, { method: issue.method, version: issue.version })?.ruleId,
      'x',
    );
    assert.equal(
      createRouter(aloneY.rules).match(issue.path, { method: issue.method, version: issue.version })?.ruleId,
      'y',
    );
  });

  it('does not conflict when versions touch but methods are disjoint', () => {
    const result = compiled([
      { id: 'g', template: '/c/{n:int[0..9]}', priority: 5, method: 'GET' },
      { id: 'p', template: '/c/{m:int[0..9]}', priority: 5, method: 'POST' },
    ]);
    assert.deepEqual(result.shadows, []);
    const router = createRouter(result.rules);
    assert.equal(router.match('/c/3', { method: 'GET' })?.ruleId, 'g');
    assert.equal(router.match('/c/3', { method: 'POST' })?.ruleId, 'p');
    assert.equal(router.match('/c/3', { method: 'DELETE' }), null);
  });

  it('reports a conflict when an unconstrained rule meets a method-scoped one', () => {
    const result = compileRules([
      { id: 'any', template: '/d/{n:int[0..9]}', priority: 3 },
      { id: 'post', template: '/d/{m:int[0..9]}', priority: 3, method: 'POST' },
    ]);
    assert.equal(result.ok, false);
    if (result.ok) throw new Error('expected failure');
    const issue = result.issues[0];
    assert.equal(issue.type, 'conflict');
    if (issue.type !== 'conflict') throw new Error('bad issue');
    assert.equal(issue.method, 'POST');
  });

  it('does not shadow across versions the higher rule does not handle', () => {
    const result = compiled([
      { id: 'guard', template: '/e/{n:int[0..9]}', priority: 100, version: { from: 1, to: 2 } },
      { id: 'lo', template: '/e/{m:int[0..9]}', priority: 1, version: { from: 1, to: 3 } },
    ]);
    assert.equal(result.shadows.find((s) => s.shadowedRule === 'lo'), undefined);
    const router = createRouter(result.rules);
    assert.equal(router.match('/e/5', { version: 1 })?.ruleId, 'guard');
    assert.equal(router.match('/e/5', { version: 2 })?.ruleId, 'lo');
  });

  it('shadows only when every version cell of the target is covered jointly', () => {
    const result = compiled([
      { id: 'hi1', template: '/f/{n:int[0..9]}', priority: 100, version: { from: 1, to: 2 } },
      { id: 'hi2', template: '/f/{n:int[0..9]}', priority: 100, version: { from: 2, to: 3 } },
      { id: 'lo', template: '/f/{m:int[0..9]}', priority: 1, version: { from: 1, to: 3 } },
    ]);
    const shadow = result.shadows.find((s) => s.shadowedRule === 'lo');
    assert.ok(shadow, 'lo must be shadowed by the two version cells');
    if (!shadow) return;
    assert.deepEqual(shadow.coveringRules.sort(), ['hi1', 'hi2']);
    // The witness is a concrete request inside the lo interval.
    assert.ok(shadow.witness.version === 1 || shadow.witness.version === 2);
    assert.equal(shadow.witness.method, 'GET');
    const router = createRouter(result.rules);
    assert.equal(
      router.match(shadow.witness.path, {
        method: shadow.witness.method,
        version: shadow.witness.version,
      })?.ruleId,
      shadow.witness.hitRule,
    );
  });
});

/* ------------------------- HEAD handling --------------------------- */

describe('HEAD resolution and same-version GET fallback', () => {
  const ruleSet: RouteRuleInput[] = [
    { id: 'getAll', template: '/h/{id:int[0..9]}', priority: 10, method: 'GET' },
    { id: 'headV2', template: '/h/{id:int[0..9]}', priority: 10, method: 'HEAD', version: { from: 2, to: 3 } },
  ];

  it('prefers an explicit HEAD rule at the requested version', () => {
    const router = createRouter(compiled(ruleSet).rules);
    const hit = router.match('/h/4', { method: 'HEAD', version: 2 });
    assert.equal(hit?.ruleId, 'headV2');
    assert.equal(hit?.matchedMethod, 'HEAD');
    assert.equal(hit?.fallbackFrom, null);
  });

  it('falls back to the same-version GET rule where the HEAD rule does not reach', () => {
    const router = createRouter(compiled(ruleSet).rules);
    for (const version of [1, 3]) {
      const hit = router.match('/h/4', { method: 'HEAD', version });
      assert.equal(hit?.ruleId, 'getAll');
      assert.equal(hit?.matchedMethod, 'GET');
      assert.equal(hit?.fallbackFrom, 'HEAD');
      assert.equal(hit?.version, version);
      assert.deepEqual(hit?.params, { id: 4 });
    }
  });

  it('looks only at the requested version for both HEAD and the GET fallback', () => {
    const result = compiled([
      { id: 'getV1', template: '/i/{id:int[0..9]}', priority: 10, method: 'GET', version: { from: 1, to: 2 } },
      { id: 'headV3', template: '/i/{id:int[0..9]}', priority: 10, method: 'HEAD', version: { from: 3, to: 4 } },
    ]);
    const router = createRouter(result.rules);
    // HEAD at version 2: no HEAD rule at 2, no GET rule at 2 either -> null.
    assert.equal(router.match('/i/5', { method: 'HEAD', version: 2 }), null);
    assert.equal(router.match('/i/5', { method: 'HEAD', version: 3 })?.ruleId, 'headV3');
    // HEAD at version 1: no HEAD rule, GET at 1 answers.
    assert.equal(router.match('/i/5', { method: 'HEAD', version: 1 })?.ruleId, 'getV1');
  });

  it('does not fall back to GET for other methods', () => {
    const router = createRouter(compiled(ruleSet).rules);
    assert.equal(router.match('/h/4', { method: 'POST', version: 2 }), null);
  });

  it('does not mark an explicit HEAD rule shadowed by a GET-only higher rule', () => {
    const result = compiled([
      { id: 'getHi', template: '/j/{n:int[0..9]}', priority: 100, method: 'GET' },
      { id: 'headLo', template: '/j/{n:int[0..9]}', priority: 1, method: 'HEAD' },
    ]);
    // GET cannot silently answer HEAD while an explicit HEAD rule exists.
    assert.equal(result.shadows.find((s) => s.shadowedRule === 'headLo'), undefined);
    const router = createRouter(result.rules);
    assert.equal(router.match('/j/3', { method: 'HEAD' })?.ruleId, 'headLo');
  });

  it('shadows a HEAD-only rule when a higher-priority HEAD rule covers it', () => {
    const result = compiled([
      { id: 'headHi', template: '/k/{n:int[0..9]}', priority: 100, method: 'HEAD' },
      { id: 'headLo', template: '/k/{m:int[0..5]}', priority: 1, method: 'HEAD' },
    ]);
    const shadow = result.shadows.find((s) => s.shadowedRule === 'headLo');
    assert.ok(shadow);
    assert.equal(shadow?.witness.method, 'HEAD');
    assert.equal(shadow?.witness.hitRule, 'headHi');
  });
});

/* -------------------- shadow reports with scopes ------------------- */

describe('scoped shadow reports', () => {
  it('reports only rules that share at least one path with the target', () => {
    const result = compiled([
      { id: 'realCover', template: '/c/{n:int[0..9]}', priority: 10 },
      { id: 'otherLength', template: '/c/{a:[a-z]}/{b:[a-z]}', priority: 10 },
      { id: 'target', template: '/c/{m:int[0..9]}', priority: 1 },
    ]);
    const shadow = result.shadows.find((s) => s.shadowedRule === 'target');
    assert.ok(shadow);
    assert.deepEqual(shadow?.coveringRules, ['realCover']);
  });

  it('does not shadow a shorter rule with a longer higher rule', () => {
    const result = compiled([
      { id: 'longer', template: '/g/{a:int[1..10]}/{b:int[1..10]}', priority: 10 },
      { id: 'short', template: '/g/{n:int[1..10]}', priority: 1 },
    ]);
    assert.equal(result.shadows.find((s) => s.shadowedRule === 'short'), undefined);
  });

  it('keeps the published analyzeRuleShadow entry point usable', () => {
    const result = compiled([
      { id: 'hi', template: '/s/{n:int[0..9]}', priority: 10 },
      { id: 'lo', template: '/s/{m:int[0..9]}', priority: 1 },
    ]);
    const target = ruleById(result.rules, 'lo');
    const higher = result.rules.filter((r) => r.id === 'hi');
    const analysis = analyzeRuleShadow(target, higher);
    assert.equal(analysis.shadowed, true);
    assert.deepEqual(analysis.coveringRules, ['hi']);
    assert.equal(analysis.witness.hitRule, 'hi');
  });
});

/* --------------------- reverse with method/version ------------------ */

describe('reverse generation under a concrete request scope', () => {
  const ruleSet: RouteRuleInput[] = [
    { id: 'v1', template: '/r/{id:int[0..99]}', priority: 10, method: 'GET', version: { from: 1, to: 2 } },
    { id: 'v2', template: '/r/{id:int[0..99]}', priority: 10, method: 'GET', version: { from: 2, to: 3 } },
    { id: 'headV2', template: '/r/{id:int[0..99]}', priority: 10, method: 'HEAD', version: { from: 2, to: 3 } },
    { id: 'guard', template: '/r/0', priority: 100, method: 'GET', version: { from: 1, to: 2 } },
  ];

  it('round trips each requested rule under its own method and version', () => {
    const router = createRouter(compiled(ruleSet).rules);
    for (const [id, version] of [
      ['v1', 1],
      ['v2', 2],
      ['headV2', 2],
    ] as const) {
      const r = reverse(router, id, { id: 7 }, { method: id === 'headV2' ? 'HEAD' : 'GET', version });
      assert.equal(r.path, '/r/7');
      assert.equal(r.version, version);
      assert.equal(r.interceptedBy, null);
      assert.equal(router.match(r.path, { method: r.method, version: r.version })?.ruleId, id);
    }
  });

  it('reports a higher-priority rule that takes the generated path, with a reason', () => {
    const router = createRouter(compiled(ruleSet).rules);
    const r = reverse(router, 'v1', { id: 0 }, { method: 'GET', version: 1 });
    assert.equal(r.path, '/r/0');
    assert.equal(r.interceptedBy?.ruleId, 'guard');
    assert.equal(r.interceptedBy?.version, 1);
    assert.deepEqual(r.interceptedBy?.params, {});
    assert.match(r.interceptionReason ?? '', /higher-priority rule "guard"/);
    // Outside the guard's version, the generated path reaches v2 as well.
    const r2 = reverse(router, 'v1', { id: 7 }, { method: 'GET', version: 1 });
    assert.equal(r2.interceptedBy, null);
  });

  it('keeps a v2-generated path in v2 only (boundary does not leak to v1)', () => {
    const router = createRouter(compiled(ruleSet).rules);
    const r = reverse(router, 'v2', { id: 7 }, { method: 'GET', version: 2 });
    assert.equal(router.match(r.path, { method: 'GET', version: 1 })?.ruleId, 'v1');
    assert.equal(router.match(r.path, { method: 'GET', version: 2 })?.ruleId, 'v2');
    assert.equal(r.interceptedBy, null);
  });

  it('rejects a rule that cannot answer the requested method or version', () => {
    const router = createRouter(compiled(ruleSet).rules);
    assert.throws(
      () => reverse(router, 'headV2', { id: 7 }, { method: 'GET', version: 2 }),
      (e: unknown) => e instanceof RouteValidationError && e.code === 'METHOD_NOT_HANDLED',
    );
    assert.throws(
      () => reverse(router, 'v2', { id: 7 }, { method: 'GET', version: 1 }),
      (e: unknown) => e instanceof RouteValidationError && e.code === 'VERSION_NOT_HANDLED',
    );
  });

  it('explains that an explicit HEAD rule wins over a GET rule generated for HEAD', () => {
    const router = createRouter(compiled(ruleSet).rules);
    // headV2 owns version 2 for HEAD, so a GET rule generated there is taken
    // by the explicit HEAD rule even though priorities are equal.
    const r = reverse(router, 'v2', { id: 7 }, { method: 'HEAD', version: 2 });
    assert.equal(r.interceptedBy?.ruleId, 'headV2');
    assert.match(r.interceptionReason ?? '', /does not handle HEAD/);
    assert.match(r.interceptionReason ?? '', /explicit HEAD rule "headV2"/);
  });

  it('records the GET fallback identity when no HEAD rule matches', () => {
    const result = compiled([
      { id: 'getV1', template: '/t/{id:int[0..9]}', priority: 10, method: 'GET', version: { from: 1, to: 2 } },
    ]);
    const router = createRouter(result.rules);
    const r = reverse(router, 'getV1', { id: 3 }, { method: 'HEAD', version: 1 });
    assert.equal(r.interceptedBy, null);
    const hit = router.match(r.path, { method: 'HEAD', version: 1 });
    assert.equal(hit?.fallbackFrom, 'HEAD');
    assert.equal(hit?.matchedMethod, 'GET');
  });
});

/* ------------------------ legacy path-only API --------------------- */

describe('pure-path callers keep the original entry points', () => {
  const ruleSet: RouteRuleInput[] = [
    { id: 'article', template: '/articles/{id:int[1..99999]}', priority: 10 },
    { id: 'tag', template: '/articles/t/{tag:[a-z]{2..4}}', priority: 20 },
  ];

  it('router.match(path) without options behaves like before', () => {
    const router = createRouter(compiled(ruleSet).rules);
    const hit = router.match('/articles/42');
    assert.equal(hit?.ruleId, 'article');
    assert.deepEqual(hit?.params, { id: 42 });
    // New scope facts default to GET / version 0.
    assert.equal(hit?.method, 'GET');
    assert.equal(hit?.matchedMethod, 'GET');
    assert.equal(hit?.version, 0);
    assert.equal(hit?.fallbackFrom, null);
  });

  it('reverse without options uses the router defaults', () => {
    const router = createRouter(compiled(ruleSet).rules);
    const r = reverse(router, 'article', { id: 42 });
    assert.equal(r.path, '/articles/42');
    assert.equal(r.method, 'GET');
    assert.equal(r.version, 0);
    assert.equal(r.interceptedBy, null);
  });

  it('lets a caller override the router defaults', () => {
    const router = createRouter(compiled(ruleSet).rules, { method: 'POST', version: 7 });
    assert.equal(router.match('/articles/42')?.method, 'POST');
    assert.equal(router.match('/articles/42')?.version, 7);
    // Rules without method/version are still active for POST/7.
    assert.equal(router.match('/articles/42')?.ruleId, 'article');
  });
});
