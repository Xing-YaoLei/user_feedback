/**
 * Public entry point for query-cost admission.
 *
 * `admit(request)` plans a structured selection tree, folds its exact
 * upper-bound cost, compares it against an optional budget, and returns either
 * an admitted result with a fully reviewable cost decomposition or a structured
 * rejection with the parameters and fragment sources that drove the decision.
 *
 * The function never throws for anticipated plan failures; they surface as
 * `{ admitted: false, rejection }`. Programmer errors in the caller's own
 * numbers (for example an invalid budget) also surface as rejections, so the
 * boundary stays total.
 */

import type {
  AdmissionRequest,
  AdmissionResult,
  CostBreakdown,
  Rejection,
  ServiceCost,
  ServiceCostItem,
  VariableBindings,
} from './types.ts';
import { AdmissionError } from './errors.ts';
import { planSelection } from './planner.ts';
import { computeCost } from './cost.ts';
import { parseBudget } from './numeric.ts';

export { auditBreakdown, auditServiceCosts } from './cost.ts';
export type { AuditResult } from './cost.ts';
export type * from './types.ts';

function rejectionResult(rejection: Rejection, breakdown?: CostBreakdown): AdmissionResult {
  return breakdown === undefined
    ? { admitted: false, rejection }
    : { admitted: false, rejection, breakdown };
}

function asError(error: unknown): AdmissionError {
  if (error instanceof AdmissionError) return error;
  // An unexpected internal failure must still be reported structurally.
  return new AdmissionError({
    code: 'INVALID_SELECTION',
    message: `admission failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
  });
}

/**
 * Admit or reject a query by its upper-bound cost.
 *
 * Pipeline:
 * 1. Interpret the optional budget (rejecting invalid budgets).
 * 2. Plan the selection: fragment expansion (shared, cycle-checked), condition
 *    filtering, and same-object merging. Unknown fragments, cycles, response-key
 *    conflicts, and unknown fields are rejected here.
 * 3. Fold exact costs over the shared DAG. Missing or out-of-range list lengths
 *    are rejected here with their actual parameters.
 * 4. Compare the exact total to the budget; on excess, reject with the
 *    dominant multiplier chain and the parameters/fragments behind it.
 * 5. Compare each service's exact worst-case cost to its optional per-service
 *    budget; on excess, reject naming the service and its largest item.
 */
export function admit(request: AdmissionRequest): AdmissionResult {
  if (request === null || typeof request !== 'object') {
    return rejectionResult({
      code: 'INVALID_SELECTION',
      message: 'admission request must be an object',
    });
  }
  if (request.selection === undefined) {
    return rejectionResult({
      code: 'INVALID_SELECTION',
      message: 'admission request must include a selection tree',
    });
  }
  if (request.fields === null || typeof request.fields !== 'object') {
    return rejectionResult({
      code: 'INVALID_SELECTION',
      message: 'admission request must include a service field map',
    });
  }

  // 1. Budget interpretation. An invalid budget is a caller error and must not
  // be treated as absent, which would silently admit everything.
  let budget: bigint | undefined;
  if (request.maxCost !== undefined) {
    const parsed = parseBudget(request.maxCost);
    if (!parsed.ok) {
      return { admitted: false, rejection: {
        code: 'INVALID_BUDGET',
        message: parsed.message,
        maxCost: request.maxCost,
        maxCostExact: typeof request.maxCost === 'bigint' ? request.maxCost.toString(10) : String(request.maxCost),
      }, maxCost: request.maxCost };
    }
    budget = parsed.budget;
  }

  // Per-service budgets are interpreted up front for the same reason: an
  // invalid per-service number must reject, never be silently dropped.
  let serviceBudgets: ReadonlyMap<string, bigint> | undefined;
  if (request.serviceBudgets !== undefined) {
    const parsedBudgets = parseServiceBudgets(request.serviceBudgets);
    if (!parsedBudgets.ok) {
      return { admitted: false, rejection: parsedBudgets.rejection };
    }
    serviceBudgets = parsedBudgets.budgets;
  }

  const variables: VariableBindings = request.variables ?? {};
  const fragments = request.fragments ?? [];

  // 2. Planning.
  let root;
  try {
    root = planSelection({
      selection: request.selection,
      fragments,
      variables,
      fields: request.fields,
    });
  } catch (error) {
    const admissionError = asError(error);
    return { admitted: false, rejection: admissionError.rejection, maxCost: request.maxCost };
  }

  // 3. Exact cost fold.
  let breakdown: CostBreakdown;
  try {
    breakdown = computeCost({ root, fields: request.fields, variables });
  } catch (error) {
    const admissionError = asError(error);
    return { admitted: false, rejection: admissionError.rejection, maxCost: request.maxCost };
  }

  // 4. Budget comparison, exact even outside the safe-integer range.
  if (budget !== undefined) {
    const total = BigInt(breakdown.totalExact);
    if (total > budget) {
      return {
        admitted: false,
        breakdown,
        maxCost: request.maxCost,
        rejection: {
          code: 'COST_EXCEEDED',
          message:
            `upper-bound cost ${breakdown.totalExact} exceeds the admitted budget ` +
            `${budget.toString(10)}`,
          total: breakdown.total,
          totalExact: breakdown.totalExact,
          maxCost: request.maxCost,
          maxCostExact: budget.toString(10),
          parameters: breakdown.parameters,
          // Provenance of the overrun: every fragment that appears on the
          // dominant path, plus the sources of every length parameter that
          // participated anywhere in the computation.
          sourceFragments: uniqueStrings([
            ...breakdown.dominant.sourceFragments,
            ...breakdown.parameters.map((parameter) => parameter.sourceFragment),
          ]),
          multiplierPath: breakdown.dominant,
        },
      };
    }
  }

  // 5. Per-service budget comparison. The request-wide total may fit while one
  // downstream alone reads too much; each service is checked independently on
  // the same exact integer rules. Services are visited in sorted order so the
  // first reported overrun is deterministic.
  if (serviceBudgets !== undefined) {
    const serviceRejection = checkServiceBudgets({
      breakdown,
      serviceBudgets,
      rawServiceBudgets: request.serviceBudgets ?? {},
    });
    if (serviceRejection !== undefined) {
      return {
        admitted: false,
        breakdown,
        maxCost: request.maxCost,
        rejection: serviceRejection,
      };
    }
  }

  return { admitted: true, breakdown, maxCost: request.maxCost };
}

/**
 * Interpret the per-service budget map. Keys must name non-empty services and
 * values must be non-negative safe integers or bigints, mirroring
 * `parseBudget` for the request-wide budget.
 */
function parseServiceBudgets(
  raw: Readonly<Record<string, number | bigint>>,
):
  | { readonly ok: true; readonly budgets: ReadonlyMap<string, bigint> }
  | { readonly ok: false; readonly rejection: Rejection } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      rejection: {
        code: 'INVALID_SERVICE_BUDGET',
        message: 'serviceBudgets must be an object keyed by service name',
      },
    };
  }
  const budgets = new Map<string, bigint>();
  for (const service of Object.keys(raw).sort()) {
    if (service.length === 0) {
      return {
        ok: false,
        rejection: {
          code: 'INVALID_SERVICE_BUDGET',
          message: 'a service budget must be keyed by a non-empty service name',
          service: '',
        },
      };
    }
    const parsed = parseBudget(raw[service]);
    if (!parsed.ok) {
      return {
        ok: false,
        rejection: {
          code: 'INVALID_SERVICE_BUDGET',
          message: `service budget for "${service}" is invalid: ${parsed.message}`,
          service,
          serviceBudget: raw[service],
          serviceBudgetExact:
            typeof raw[service] === 'bigint'
              ? raw[service].toString(10)
              : String(raw[service]),
        },
      };
    }
    budgets.set(service, parsed.budget);
  }
  return { ok: true, budgets };
}

/**
 * Compare every declared per-service budget against the worst-case cost
 * booked for that service. Returns a structured rejection for the first
 * (alphabetically first) service over its limit, naming the service and the
 * single selection item that contributed most to the overrun.
 */
function checkServiceBudgets(args: {
  readonly breakdown: CostBreakdown;
  readonly serviceBudgets: ReadonlyMap<string, bigint>;
  readonly rawServiceBudgets: Readonly<Record<string, number | bigint>>;
}): Rejection | undefined {
  const byService = new Map<string, ServiceCost>();
  for (const service of args.breakdown.serviceCosts.services) {
    byService.set(service.service, service);
  }

  for (const service of [...args.serviceBudgets.keys()].sort()) {
    const limit = args.serviceBudgets.get(service)!;
    const accounted = byService.get(service);
    const costExact = accounted === undefined ? '0' : accounted.totalExact;
    const cost = BigInt(costExact);
    if (cost <= limit) continue;

    // The selection item that pushed the service over its limit: the largest
    // exact item contribution, with the step order breaking ties.
    const dominantItem = pickDominantItem(accounted?.items ?? []);
    const itemLabel =
      dominantItem === undefined
        ? 'no attributed selection item'
        : `selection item "${dominantItem.path}" (field "${dominantItem.field}", ` +
          `contribution ${dominantItem.contributionExact})`;

    return {
      code: 'SERVICE_BUDGET_EXCEEDED',
      message:
        `service "${service}" worst-case cost ${costExact} exceeds its admitted ` +
        `budget ${limit.toString(10)}; driven by ${itemLabel}`,
      service,
      serviceCostExact: costExact,
      serviceBudget: args.rawServiceBudgets[service],
      serviceBudgetExact: limit.toString(10),
      serviceItem: dominantItem,
      parameters: args.breakdown.parameters,
      sourceFragments:
        dominantItem === undefined ? [] : [...dominantItem.sourceFragments],
    };
  }
  return undefined;
}

/** The largest-contributing item of a service, step order breaking ties. */
function pickDominantItem(items: readonly ServiceCostItem[]): ServiceCostItem | undefined {
  let best: ServiceCostItem | undefined;
  for (const item of items) {
    if (best === undefined || BigInt(item.contributionExact) > BigInt(best.contributionExact)) {
      best = item;
    }
  }
  return best;
}

/** Collect defined strings in first-seen order. */
function uniqueStrings(values: readonly (string | undefined)[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (value === undefined || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}
