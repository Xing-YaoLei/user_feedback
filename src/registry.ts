import type {
  Direction,
  Schema,
  TypePath,
  WireValue,
} from './types.ts';
import { CompatibilityError, ParseError, SchemaValidationError, renderPath } from './errors.ts';
import { validateSchema } from './validate.ts';
import type { ValidatedSchema } from './validate.ts';
import { CompatChecker, buildCounterexample } from './compat.ts';
import type { CheckOutcome } from './compat.ts';
import { buildPlan } from './plan.ts';
import type { Plan } from './plan.ts';

/** One ordered writer -> reader pair together with its resolution plan. */
export interface PairPlan {
  writerVersion: string;
  readerVersion: string;
  plan: Plan;
}

export interface RegistrationResult {
  version: string;
  /** Plans proven compatible under the requested direction policy. */
  checkedPlans: PairPlan[];
}

export interface CandidateRegistrationResult {
  version: string;
}

/**
 * A caller's one-shot activation request: the non-empty set of versions that
 * may write production traffic and the non-empty set of versions that must
 * read it.
 */
export interface ActivationRequest {
  writeVersions: readonly string[];
  readVersions: readonly string[];
}

/**
 * The published active manifest. Both version sets and the resolution plan
 * for every write -> read pair are published together, atomically.
 */
export interface ActiveManifest {
  writeVersions: string[];
  readVersions: string[];
  plans: PairPlan[];
}

function pairKey(writerVersion: string, readerVersion: string): string {
  return `${writerVersion}=>${readerVersion}`;
}

/**
 * Validate an activation version set: it must be a non-empty array of
 * non-empty version names. Duplicates are collapsed while preserving order.
 */
function normalizeVersionSet(
  value: readonly string[] | undefined,
  label: string,
): string[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`activation ${label} must be an array of version names`);
  }
  if (value.length === 0) {
    throw new RangeError(`activation ${label} must not be empty`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const version of value) {
    if (typeof version !== 'string' || version.length === 0) {
      throw new TypeError(`activation ${label} must contain non-empty version names`);
    }
    if (seen.has(version)) continue;
    seen.add(version);
    out.push(version);
  }
  return out;
}

/**
 * Central schema registry. New and old producers/consumers run side by side;
 * every registration is checked against all previously registered versions
 * under the selected direction policy, and a failed registration leaves the
 * existing version set untouched.
 */
export class SchemaRegistry {
  private readonly versions = new Map<string, ValidatedSchema>();
  private readonly order: string[] = [];
  private readonly planCache = new Map<string, Plan>();
  /**
   * Validated schemas staged by `registerCandidate`. Candidates are inert:
   * they serve no traffic and are not part of any manifest until `activate`
   * publishes a set that references them.
   */
  private readonly candidates = new Map<string, ValidatedSchema>();
  /** Last successfully published manifest; keeps serving after failures. */
  private active: ActiveManifest | undefined;

  listVersions(): string[] {
    return [...this.order];
  }

  listCandidates(): string[] {
    return [...this.candidates.keys()];
  }

  has(version: string): boolean {
    return this.versions.has(version);
  }

  hasCandidate(version: string): boolean {
    return this.candidates.has(version);
  }

  getSchema(version: string): Schema {
    const vs = this.requireVersion(version);
    return vs.schema;
  }

  /**
   * Validate and register a new schema version.
   *
   * @param direction
   *   backward    - old writers' messages stay readable by the new schema
   *   forward     - the new writer's messages stay readable by old readers
   *   bidirectional - both
   * @throws SchemaValidationError for malformed schemas
   * @throws CompatibilityError (with type path and encodable counterexample)
   *   when the policy is violated; the registered version set is unchanged.
   */
  register(schema: Schema, direction: Direction): RegistrationResult {
    const candidate = validateSchema(schema);
    if (this.isKnown(candidate.schema.version)) {
      throw new CompatibilityError(
        `schema version '${candidate.schema.version}' is already registered`,
        'duplicate-version',
        [{ kind: 'root' }],
        candidate.schema.version,
        candidate.schema.version,
        candidate.rootSample,
      );
    }

    const checkedPlans: RegistrationResult['checkedPlans'] = [];
    for (const oldVersion of this.order) {
      const old = this.versions.get(oldVersion) as ValidatedSchema;

      if (direction === 'backward' || direction === 'bidirectional') {
        // old write -> new read
        const plan = this.analyzePair(old, candidate);
        checkedPlans.push({
          writerVersion: oldVersion,
          readerVersion: candidate.schema.version,
          plan,
        });
      }
      if (direction === 'forward' || direction === 'bidirectional') {
        // new write -> old read
        const plan = this.analyzePair(candidate, old);
        checkedPlans.push({
          writerVersion: candidate.schema.version,
          readerVersion: oldVersion,
          plan,
        });
      }
    }

    // Atomic commit: only reached when every check passed.
    this.versions.set(candidate.schema.version, candidate);
    this.order.push(candidate.schema.version);
    return { version: candidate.schema.version, checkedPlans };
  }

  /**
   * Stage a candidate schema version without making it active.
   *
   * Only the schema itself is validated (structure, references, defaults and
   * finite inhabitability). No compatibility checks run here: a candidate is
   * inert and serves no traffic until {@link activate} publishes a manifest
   * that references it. This is the entry point for introducing a new wire
   * version that is not yet readable by existing consumers.
   *
   * @throws SchemaValidationError for malformed schemas or duplicate names
   */
  registerCandidate(schema: Schema): CandidateRegistrationResult {
    const candidate = validateSchema(schema);
    const version = candidate.schema.version;
    if (this.isKnown(version)) {
      throw new SchemaValidationError(
        `schema version '${version}' is already registered or staged as a candidate`,
      );
    }
    this.candidates.set(version, candidate);
    return { version };
  }

  /**
   * Publish an active manifest in one shot.
   *
   * The caller submits the non-empty set of versions that may write traffic
   * and the non-empty set of versions that must read it. Every write -> read
   * combination is checked with the same analysis used by {@link analyze}
   * (and therefore the same field path and encodable counterexample format).
   *
   * If any combination is incompatible, a {@link CompatibilityError} is
   * thrown carrying that pair's writer/reader versions, type path and
   * counterexample; the previously published manifest keeps serving and no
   * candidate is promoted.
   *
   * If every combination passes, both version sets and the reusable
   * resolution plan for each pair are published together, and any referenced
   * candidates become registered versions.
   *
   * @throws ParseError when a referenced version is neither registered nor a
   *   candidate
   * @throws TypeError/RangeError when a version set is malformed or empty
   * @throws CompatibilityError when any write -> read pair is incompatible
   */
  activate(request: ActivationRequest): ActiveManifest {
    const writeVersions = normalizeVersionSet(
      request?.writeVersions,
      'writeVersions',
    );
    const readVersions = normalizeVersionSet(
      request?.readVersions,
      'readVersions',
    );

    // Resolve up front so a bad version name cannot leave half a manifest.
    const resolved = new Map<string, ValidatedSchema>();
    for (const version of [...writeVersions, ...readVersions]) {
      if (resolved.has(version)) continue;
      resolved.set(version, this.requireKnown(version));
    }

    const plans: PairPlan[] = [];
    const seenPairs = new Set<string>();
    for (const writerVersion of writeVersions) {
      for (const readerVersion of readVersions) {
        const key = pairKey(writerVersion, readerVersion);
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);
        const writer = resolved.get(writerVersion) as ValidatedSchema;
        const reader = resolved.get(readerVersion) as ValidatedSchema;
        // analyzePair throws a CompatibilityError (versions, path,
        // counterexample) before any state is mutated.
        const plan = this.analyzePair(writer, reader);
        plans.push({ writerVersion, readerVersion, plan });
      }
    }

    // Atomic publish: promote referenced candidates, then swap the manifest.
    for (const version of resolved.keys()) {
      const staged = this.candidates.get(version);
      if (staged && !this.versions.has(version)) {
        this.versions.set(version, staged);
        this.order.push(version);
      }
      this.candidates.delete(version);
    }
    const manifest: ActiveManifest = Object.freeze({
      writeVersions: Object.freeze([...writeVersions]) as string[],
      readVersions: Object.freeze([...readVersions]) as string[],
      plans: Object.freeze(plans.slice()) as PairPlan[],
    });
    this.active = manifest;
    return manifest;
  }

  /** The currently published manifest, or undefined before the first activation. */
  getActiveManifest(): ActiveManifest | undefined {
    return this.active;
  }

  /**
   * Analyze one ordered version pair. Returns a reusable plan when
   * compatible; throws a CompatibilityError carrying the type path and a
   * finite wire counterexample otherwise.
   */
  analyze(writerVersion: string, readerVersion: string): Plan {
    const w = this.requireVersion(writerVersion);
    const r = this.requireVersion(readerVersion);
    const outcome = new CompatChecker(w, r).checkRoot();
    if (outcome.ok) {
      return this.getPlan(writerVersion, readerVersion);
    }
    throw this.toError(w, r, outcome);
  }

  /**
   * Return the reusable resolution plan for an ordered pair, building it on
   * first use. Incompatible pairs get a best-effort plan whose trap nodes
   * reproduce the static failure reason and path at runtime.
   */
  getPlan(writerVersion: string, readerVersion: string): Plan {
    const key = `${writerVersion}=>${readerVersion}`;
    const cached = this.planCache.get(key);
    if (cached) return cached;
    const w = this.requireVersion(writerVersion);
    const r = this.requireVersion(readerVersion);
    const plan = buildPlan(w, r);
    this.planCache.set(key, plan);
    return plan;
  }

  /** Parse a wire message with its own schema version. */
  parse(version: string, message: WireValue): WireValue {
    const plan = this.getPlan(version, version);
    return plan.convert(message);
  }

  /**
   * Parse a message written by `writerVersion` using `readerVersion`.
   *
   * For compatible pairs this is the reusable cross-version plan. For
   * incompatible pairs the best-effort plan is executed, and a static
   * counterexample fails here with the same reason and type path reported by
   * {@link analyze}.
   */
  parseAcross(
    writerVersion: string,
    readerVersion: string,
    message: WireValue,
  ): WireValue {
    return this.getPlan(writerVersion, readerVersion).convert(message);
  }

  private analyzePair(writer: ValidatedSchema, reader: ValidatedSchema): Plan {
    const outcome: CheckOutcome = new CompatChecker(writer, reader).checkRoot();
    if (!outcome.ok) {
      throw this.toError(writer, reader, outcome);
    }
    const key = `${writer.schema.version}=>${reader.schema.version}`;
    let plan = this.planCache.get(key);
    if (!plan) {
      plan = buildPlan(writer, reader);
      this.planCache.set(key, plan);
    }
    return plan;
  }

  private toError(
    writer: ValidatedSchema,
    reader: ValidatedSchema,
    outcome: CheckOutcome,
  ): CompatibilityError {
    if (outcome.ok) {
      throw new Error('toError called on a successful outcome');
    }
    const failure = outcome.failure;
    const fullCounterexample = buildCounterexample(
      writer,
      writer.schema.root,
      failure.path,
      failure.counterexample,
    );
    const path: TypePath = failure.path;
    return new CompatibilityError(
      `incompatible schemas (writer '${writer.schema.version}' -> reader '${reader.schema.version}'): ` +
        `${failure.reason} at ${renderPath(path)}`,
      failure.reason,
      path,
      writer.schema.version,
      reader.schema.version,
      fullCounterexample,
    );
  }

  private isKnown(version: string): boolean {
    return this.versions.has(version) || this.candidates.has(version);
  }

  /** Resolve a registered or staged candidate (used by activation). */
  private requireKnown(version: string): ValidatedSchema {
    const vs = this.versions.get(version) ?? this.candidates.get(version);
    if (!vs) {
      throw new ParseError(
        `unknown schema version '${version}'`,
        'unknown-version',
        [{ kind: 'root' }],
      );
    }
    return vs;
  }

  /**
   * Resolve an active (registered) version. Candidates are inert: they only
   * begin serving traffic once `activate` publishes them.
   */
  private requireVersion(version: string): ValidatedSchema {
    const vs = this.versions.get(version);
    if (!vs) {
      throw new ParseError(
        `unknown schema version '${version}'`,
        'unknown-version',
        [{ kind: 'root' }],
      );
    }
    return vs;
  }
}
