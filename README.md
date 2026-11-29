# Route Template Compiler

A dependency-free TypeScript implementation for Node.js that compiles route
templates, decides **exactly** whether their parameter languages overlap,
matches runtime paths and reverse-generates canonical paths from parameters.

## Template syntax

Templates are slash-separated units; every unit is one of:

| Unit | Meaning |
| --- | --- |
| `literal` | literal segment (escape braces/backslashes with `\`) |
| `{name:int[min..max]}` | integer parameter; matches canonical decimal numbers in the inclusive range |
| `{name:[a-z0-9]}` | character-set parameter, default length exactly 1 |
| `{name:[a-z]{2..4}}` | character-set parameter with length constraint (`{n}` or `{min..max}`) |
| `{name:[A-Z]{3}}?` | optional segment (trailing `?`) |
| `{*name:[a-z]{1..8}}` | tail capture: zero or more trailing segments, keeping segment boundaries |

Character sets support literal characters, `a-z` ranges and the escapes
`\-`, `\]`, `\\`.

## Rules: path, method and version scope

Every rule may also declare an HTTP method scope and an integer API version
range:

| Field | Meaning |
| --- | --- |
| `method?: string \| string[]` | methods handled (case-insensitive, normalized to uppercase). Omitted = **every** method. |
| `version?: { from?: number; to?: number }` | half-open integer interval `[from, to)`. Omitted endpoints are unbounded. Omitted field = every version. |

Two rules can share a path template and be handled by different rules in two
adjacent versions; `version: { from: 1, to: 2 }` and `version: { from: 2, to: 3 }`
**touch at 2 without overlapping** (2 belongs to the second rule).

## Compilation guarantees

`compileRules(rules)` takes rules with stable string ids and integer
priorities and returns either:

- `{ ok: true, rules, shadows }` — rules sorted by priority (high to low);
  `shadows` lists rules whose **entire match range** (every method it handles,
  every version in its interval, every path in its parameter language) is
  covered by the joint set of strictly higher-priority rules (including
  coverage assembled from several partial covers), with a concrete witness
  request `{ method, version, path, hitRule }`; or
- `{ ok: false, issues }` — fatal problems, each carrying replayable evidence:
  - `conflict`: two rules at the **same** priority that are actually active
    for one request — their method scopes, version intervals and path
    languages must **all** intersect. The report carries the witness
    `method`, `version`, `path` and both parameter bindings;
  - `ambiguity`: one template that can bind the same concrete path in two
    different ways (e.g. an optional segment in front of a tail capture),
    with the two bindings and the differing parameters.

Same-priority rules whose methods are disjoint, or whose version intervals
only touch, never conflict even when their path templates are identical.
A rule is reported as shadowed **only** when its whole match range is hidden;
a higher-priority rule that covers only part of the method/version range
leaves the target visible.

All overlap, containment and shadow decisions operate on the whole parameter
language. Integer × character-set intersection is decided by a range-aware
digit DP, so million-wide integer ranges never get enumerated. Results are
independent of template registration order (output is deterministically
sorted).

## HEAD resolution

`HEAD` is resolved specially and always **at the requested version**:

1. Prefer an explicit `HEAD`-handling rule that matches the path;
2. only if no `HEAD` rule matches the path at that version, fall back to a
   `GET` rule at the **same** version (`matchedMethod: 'GET'`,
   `fallbackFrom: 'HEAD'`).

`HEAD` never falls back to a `GET` rule from another version, and other
methods never inherit this fallback. Because the fallback only applies when
no `HEAD` rule matches, an explicit `HEAD` rule is not shadowed by a
`GET`-only higher-priority rule.

## Reverse generation

`reverse(router, ruleId, params, { method, version })` generates the path
under the requested scope and re-matches it under that same scope. If the
round trip does not land on the requested rule, the result reports the actual
winner as `interceptedBy` together with a human-readable
`interceptionReason` (higher-priority rule, HEAD→GET fallback, or an explicit
HEAD rule answering first). Requesting a rule outside its own method or
version range is a validation error (`METHOD_NOT_HANDLED` /
`VERSION_NOT_HANDLED`).

The original pure-path entrances keep working: `router.match(path)` and
`reverse(router, id, params)` use the router defaults (`GET`, version `0`
unless `createRouter(rules, { method, version })` overrides them), and rules
without a method/version are active for every scope.

## Path decoding / encoding

Input paths are split on the **raw** slashes first; each segment is then
percent-decoded exactly once as strict UTF-8 (overlong encodings, surrogates
and truncated sequences are rejected with a segment/byte-offset location).
A slash produced by decoding `%2F` stays inside its segment, and tail
captures preserve every segment boundary. Reverse generation emits canonical
uppercase percent encoding (only RFC 3986 unreserved characters stay
literal), so re-decoding and re-encoding is idempotent.

## Usage

```ts
import { compileRules, createRouter, reverse } from './src/index.ts';

const result = compileRules([
  { id: 'article', template: '/articles/{id:int[1..99999]}', priority: 10 },
  { id: 'tag',     template: '/articles/t/{tag:[a-z]{2..4}}', priority: 20 },
  { id: 'files',   template: '/files/{*path:[a-zA-Z0-9.-]{1..16}}', priority: 5 },

  // same path template, adjacent versions handled by different rules
  { id: 'listV1', template: '/articles', priority: 6, method: 'GET', version: { from: 1, to: 2 } },
  { id: 'listV2', template: '/articles', priority: 6, method: 'GET', version: { from: 2, to: 3 } },

  // HEAD rule covering only version 2
  { id: 'headV2', template: '/articles', priority: 7, method: 'HEAD', version: { from: 2, to: 3 } },
]);
if (!result.ok) {
  // result.issues contains conflicts/ambiguities with witness paths
  throw new Error(JSON.stringify(result.issues, null, 2));
}

const router = createRouter(result.rules);
router.match('/articles/42');
// { ruleId: 'article', template: '/articles/{id:int[1..99999]}',
//   priority: 10, params: { id: 42 }, method: 'GET', version: 0, ... }

router.match('/articles', { method: 'GET', version: 2 });
// { ruleId: 'listV2', ... }
router.match('/articles', { method: 'HEAD', version: 2 });
// { ruleId: 'headV2', matchedMethod: 'HEAD', fallbackFrom: null, ... }
router.match('/articles', { method: 'HEAD', version: 1 });
// no HEAD rule at version 1 -> same-version GET fallback: listV1,
// { ruleId: 'listV1', matchedMethod: 'GET', fallbackFrom: 'HEAD', ... }

reverse(router, 'listV2', {}, { method: 'GET', version: 2 });
// { ruleId: 'listV2', path: '/articles', method: 'GET', version: 2,
//   interceptedBy: null, interceptionReason: null }
//
// When another rule takes the generated path, the result reports the actual
// winning rule and its bindings as `interceptedBy`, plus an explanation in
// `interceptionReason`.
```

### Public modules

- `src/parser.ts` — template parsing and validation
- `src/encoding.ts` — strict UTF-8 percent decoding / canonical encoding
- `src/segments.ts` — segment-language algebra (membership, intersection
  witnesses, exact set difference via `minus` languages, digit DP)
- `src/scope.ts` — HTTP method normalization and half-open version intervals
- `src/compiler.ts` — variant expansion, ambiguity/conflict detection, exact
  method × version × path shadow analysis
- `src/matcher.ts` — runtime matching with method/version scoping and HEAD
  fallback
- `src/reverse.ts` — validated reverse generation under a request scope with
  interception detection and explanation
- `src/index.ts` — public entry point

## Requirements and tests

- Node.js ≥ 22.6 (developed on Node.js 26); TypeScript uses only erasable
  syntax, so the code runs directly with the built-in TypeScript support — no
  compiler or dependency installation is needed.
- Run the full verification (real assertions, conflict/shadow/interception
  scenarios, zero exit only on success):

```sh
npm test
```
