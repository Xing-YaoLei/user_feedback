# Quorum policy verifier

A TypeScript module for Node.js that decides two properties of a read/write
quorum policy over a replicated store with fault domains and weighted
replicas. It answers exactly — no sampling of "minimal" quorums, no
domain-by-domain shortcut — and reports a recomputable counterexample whenever
a property fails.

## The model

A **world** is:

| Field | Meaning |
| --- | --- |
| `replicas` | finite, non-empty list of replica ids |
| `faultDomains` | replica id → exactly one fault-domain name (domains partition replicas) |
| `readWeights` / `writeWeights` | non-negative integer weight per replica, independent per operation |
| `readPolicy` / `writePolicy` | `minWeight` (minimum total weight) and `minDomains` (minimum distinct fault domains) |
| `faultBudget` | `maxDomains` whole domains may fail, plus `maxOtherReplicas` additional replicas |

A set **qualifies** as a read quorum when its total read weight ≥
`readPolicy.minWeight` **and** it touches ≥ `readPolicy.minDomains` distinct
fault domains. Write quorums are the same with write weights. Qualification is
upward closed (adding replicas never un-qualifies a set).

A **legal failure** is `(D, O)`: at most `maxDomains` whole domains plus at most
`maxOtherReplicas` individual replicas that are not already down from a
whole-domain failure. The failed replicas are the union of both parts.

Two properties are checked:

1. **Intersection safety** — for every legal failure `F`, every qualifying read
   set `R` and every qualifying write set `W` have at least one common replica
   outside `F`: `(R ∩ W) \ Failed(F) ≠ ∅`. Equivalently, no legal failure covers
   the entire intersection of any read/write quorum pair.
2. **Post-failure availability** — for every legal failure `F`, the surviving
   replicas contain a qualifying read set *and* a qualifying write set.

## How the search is exhaustive

Both checks are decided over **every** legal failure, using only sound
reductions (each is stated and proved in the code comments):

- **Maximal failures.** Only failures with both quotas filled are enumerated.
  Every legal failure is a subset of one of them, and qualification is upward
  closed, so a proof (or counterexample) at each maximal failure transfers to
  all its subsets. This is a reduction, not a sample.
- **Intersection search.** For a fixed failure `F` with survivors `S`, a
  violation exists iff some `T ⊆ S` makes `F ∪ T` a read quorum while
  `F ∪ (S \ T)` is a write quorum (their intersection is exactly `F`). The DFS
  visits every such `T`, pruning only by monotone upper bounds, so the result is
  exact.
- **Availability** is decided by measuring the full survivor set against each
  policy, which is equivalent to "some qualifying set survives" by upward
  closure.

A **work budget** (`maxFailureSets`, `maxCandidateChecks`; `0` = unlimited) can
stop the search. Any property not yet proven is reported as `undetermined`
(never silently as `holds`), and a counterexample found before the budget ran
out is always kept.

The search is fast enough for wide worlds when a counterexample exists (the
first maximal failure usually yields one immediately), but a `holds` verdict for
intersection safety must decide every canonical partition of every survivor set,
which can grow exponentially with the number of surviving replicas. On such
worlds set `maxCandidateChecks`: the property then reports `undetermined` for
whatever was not finished rather than running unbounded.

On failure the report contains the failure set (whole domains + extra
replicas), the read and/or write quorum sets, and the computed intersection /
surviving members — everything needed to recompute the result by hand. When
shrinking a witness is cheap the reported failure set is inclusion-minimal; when
the (bounded, best-effort) shrink can make no progress it reports the maximal
failure that actually produced the counterexample, which is equally valid.

## Usage

```bash
npm test                      # run the full assertion suite
npm run cli -- examples/safe-multidomain.json
npm run cli -- examples/unsafe-classic.json --verbose
npm run cli -- examples/availability-gap.json
```

CLI exit codes: `0` both hold, `1` at least one violated, `2` at least one
`undetermined`, `3` bad input.

As a module:

```ts
import { verify, formatReport } from "./src/index.ts";

const report = verify(worldSpec, {
  budget: { maxFailureSets: 200_000, maxCandidateChecks: 2_000_000 },
});
report.intersection.status; // "holds" | "violated" | "undetermined"
report.availability.status; // "holds" | "violated" | "undetermined"
console.log(formatReport(report));
```

`verify()` validates the world first (throwing `PolicyModelError` with a
specific message on bad input) and returns a `VerificationReport`. The input
JSON shape is the same object shown above; see `examples/`.

## Report shape

- `intersection.detail.kind`: `holds` (with coverage counts and a completeness
  flag) / `violated` (with `failureSet`, `failedReplicas`, `readQuorum`,
  `writeQuorum`, `intersectionReplicas`, and the always-empty
  `survivorsInIntersection`) / `undetermined` (with the exhausted budget kind).
- `availability.detail.kind`: `holds` (with the tightest surviving set, i.e. the
  closest call to losing a quorum) / `missing` (with `missing`: `read`, `write`
  or `both`, the failure set, survivors, and both capability measurements) /
  `undetermined`.
- `budgetUsed` records how much work each property consumed; `world` echoes the
  effective (clipped) fault budget and domain listing.

## Project layout

```
src/
  types.ts          world, policy, failure, report types + the model in comments
  model.ts          validation and normalized world
  quorum.ts         qualification, measurement, witness construction
  failures.ts       legal failures, maximal enumeration, witness minimization
  intersection.ts   property 1
  availability.ts   property 2
  verify.ts         top-level verify()
  report.ts         human-readable rendering
  cli.ts            command-line entry point
  combinatorics.ts  subset helpers
examples/           synthetic worlds (safe, unsafe, availability-gap)
test/               node:test suites and an independent brute-force oracle
```

## Testing approach

`npm test` runs 44 test cases across:

- `differential.test.ts` — randomized worlds cross-checked against
  `test/oracle.ts`, a separate brute-force implementation that enumerates every
  legal failure (maximal *and* non-maximal) and every replica subset as a
  candidate quorum. ~800 worlds per run, with verdict distributions confirmed
  to include both `holds` and `violated` for each property, including an
  asymmetric-weight batch that stresses read/write independence.
- `scenarios.test.ts` — hand-derived cases (R+W>N vs R+W>N+f, disjoint
  quorums, cross-domain failure quotas, zero-weight replicas supplying domains,
  zero thresholds).
- `budget.test.ts` — exhaustion → `undetermined`, counterexample retention,
  exact budget accounting.
- `validation.test.ts` — every malformed input rejected precisely.
- `properties.test.ts` — combinatorial enumeration count, determinism,
  input-order independence, monotonicity in the fault budget, and time-bounded
  runs on worlds too large for the oracle.
- `witness.test.ts` — witnesses are minimal and recomputable from first
  principles; maximal-based `holds` agrees with exhaustive legal-failure
  checks.
- `cli.test.ts` — exit codes and printed witness content.

All data is local and synthetic; no external services are used.
