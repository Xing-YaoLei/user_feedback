/**
 * Cost folding over the planned selection DAG.
 *
 * Pricing rules:
 * - scalar: `base`
 * - object: `base + Σ child`
 * - list:   `base + lengthUpperBound × Σ child`
 *
 * All arithmetic is exact `bigint`. Because the plan is a DAG, subtotals are
 * memoised per node object and every parent that lists a shared node adds its
 * subtotal afresh — which is precisely the upper bound of the *expanded*
 * response tree, computed without ever materialising it.
 *
 * The fold recurses over structural depth only (fragment reuse adds no
 * recursion), so it is safe for arbitrarily large logical expansions.
 */

import type {
  CostBreakdown,
  CostChain,
  CostFactor,
  CostStep,
  CostStepKind,
  FieldDescription,
  FieldDescriptions,
  ListTypeDescription,
  ParameterUse,
  ServiceCost,
  ServiceCostBreakdown,
  ServiceCostItem,
  UnattributedServiceCost,
  VariableBindings,
} from './types.ts';
import type { PlannedNode, PlannedRoot } from './planner.ts';
import { AdmissionError } from './errors.ts';
import { resolveListLength } from './arguments.ts';
import { baseCostToMagnitude, formatExact, isExact, saturate } from './numeric.ts';

/** One node's folded cost. */
interface NodeCost {
  readonly kind: Exclude<CostStepKind, 'root'>;
  readonly base: bigint;
  readonly multiplier: bigint;
  readonly childrenSubtotal: bigint;
  readonly subtotal: bigint;
  readonly expansion: bigint;
  readonly parameter?: ParameterUse;
}

/** Validation of a field description's structural invariants. */
function invalidDescription(
  field: string,
  description: FieldDescription | undefined,
): AdmissionError | undefined {
  if (description === undefined) {
    return new AdmissionError({
      code: 'UNKNOWN_FIELD',
      message: `field "${field}" has no description in the service field map`,
    });
  }
  if (description === null || typeof description !== 'object') {
    return new AdmissionError({
      code: 'INVALID_FIELD_DESCRIPTION',
      message: `field "${field}" has no description object`,
    });
  }
  const { baseCost, type } = description;
  const baseOk =
    (typeof baseCost === 'number' && Number.isSafeInteger(baseCost) && baseCost >= 0) ||
    (typeof baseCost === 'bigint' && baseCost >= 0n);
  if (!baseOk) {
    return new AdmissionError({
      code: 'INVALID_FIELD_DESCRIPTION',
      message: `field "${field}" has an invalid baseCost: ${String(baseCost)}`,
    });
  }
  if (type === null || typeof type !== 'object') {
    return new AdmissionError({
      code: 'INVALID_FIELD_DESCRIPTION',
      message: `field "${field}" has no type description`,
    });
  }
  if (type.kind === 'scalar' || type.kind === 'object') {
    return validateService(field, description);
  }
  if (type.kind !== 'list') {
    return new AdmissionError({
      code: 'INVALID_FIELD_DESCRIPTION',
      message: `field "${field}" has unknown type kind: ${String((type as { kind: unknown }).kind)}`,
    });
  }
  if (type.of === undefined || type.of === null || type.of.kind !== 'object') {
    return new AdmissionError({
      code: 'INVALID_FIELD_DESCRIPTION',
      message: `list field "${field}" must declare an object element type ("of")`,
    });
  }
  if (typeof type.lengthArgument !== 'string' || type.lengthArgument.length === 0) {
    return new AdmissionError({
      code: 'INVALID_FIELD_DESCRIPTION',
      message: `list field "${field}" must declare a non-empty lengthArgument`,
    });
  }
  if (
    !Number.isInteger(type.minLength) ||
    !Number.isInteger(type.maxLength) ||
    type.minLength < 0 ||
    type.maxLength < type.minLength
  ) {
    return new AdmissionError({
      code: 'INVALID_FIELD_DESCRIPTION',
      message:
        `list field "${field}" has an invalid length range ` +
        `[${String(type.minLength)}, ${String(type.maxLength)}]`,
    });
  }
  if (
    type.defaultLength !== undefined &&
    !(Number.isInteger(type.defaultLength) && type.defaultLength >= 0)
  ) {
    return new AdmissionError({
      code: 'INVALID_FIELD_DESCRIPTION',
      message: `list field "${field}" has an invalid defaultLength: ${String(type.defaultLength)}`,
    });
  }
  return validateService(field, description);
}

/** A service owner, when declared, must be a non-empty string. */
function validateService(
  field: string,
  description: FieldDescription,
): AdmissionError | undefined {
  if (description.service !== undefined) {
    if (typeof description.service !== 'string' || description.service.length === 0) {
      return new AdmissionError({
        code: 'INVALID_FIELD_DESCRIPTION',
        message: `field "${field}" has an invalid service owner: ${String(description.service)}`,
      });
    }
  }
  return undefined;
}

/** Fold one planned node's cost, memoised by node object. */
function foldNode(
  node: PlannedNode,
  fields: FieldDescriptions,
  variables: VariableBindings,
  memo: Map<PlannedNode, NodeCost>,
): NodeCost {
  const cached = memo.get(node);
  if (cached !== undefined) return cached;

  const description = fields[node.field];
  const invalid = invalidDescription(node.field, description);
  if (invalid !== undefined) throw invalid;
  const resolved = description!;

  const base = baseCostToMagnitude(resolved.baseCost, `baseCost of field "${node.field}"`);
  const kind = resolved.type.kind;

  let childrenSubtotal = 0n;
  let childrenExpansion = 0n;
  for (const child of node.children) {
    const childCost = foldNode(child, fields, variables, memo);
    childrenSubtotal += childCost.subtotal;
    childrenExpansion += childCost.expansion;
  }

  let multiplier = 1n;
  let parameter: ParameterUse | undefined;
  let expansion: bigint;

  if (kind === 'scalar') {
    if (node.children.length > 0) {
      // Dropping sub-selections would understate the cost, so a scalar that
      // claims children is treated as a malformed plan rather than ignored.
      throw new AdmissionError({
        code: 'INVALID_SELECTION',
        message: `scalar field "${node.field}" must not carry sub-selections`,
        path: node.path,
        sourceFragments: node.sourceFragments,
      });
    }
    expansion = 1n;
  } else if (kind === 'object') {
    expansion = 1n + childrenExpansion;
  } else {
    const list = resolved.type as ListTypeDescription;
    const length = resolveListLength({
      node: {
        field: node.field,
        alias: node.alias,
        arguments: node.arguments,
      },
      describe: list,
      variables,
      path: node.path,
      field: node.field,
      sourceFragment: node.sourceFragments[0],
    });
    if (!length.ok) throw length.rejection;
    multiplier = BigInt(length.length);
    parameter = length.parameter;
    expansion = 1n + multiplier * childrenExpansion;
  }

  const childContribution =
    kind === 'list' ? multiplier * childrenSubtotal : childrenSubtotal;
  const subtotal = base + childContribution;

  const cost: NodeCost = {
    kind: kind === 'scalar' ? 'scalar' : kind === 'object' ? 'object' : 'list',
    base,
    multiplier,
    childrenSubtotal,
    subtotal,
    expansion,
    parameter,
  };
  memo.set(node, cost);
  return cost;
}

/** Breadth-first walk recording every unique node and its incoming edge count. */
function collectGraph(root: PlannedRoot): {
  readonly order: readonly PlannedNode[];
  readonly incoming: Map<PlannedNode, number>;
} {
  const incoming = new Map<PlannedNode, number>();
  const order: PlannedNode[] = [];
  const seen = new Set<PlannedNode>();
  const queue: PlannedNode[] = [];

  for (const child of root.children) {
    incoming.set(child, (incoming.get(child) ?? 0) + 1);
    if (!seen.has(child)) {
      seen.add(child);
      queue.push(child);
      order.push(child);
    }
  }
  for (let i = 0; i < queue.length; i += 1) {
    for (const child of queue[i].children) {
      incoming.set(child, (incoming.get(child) ?? 0) + 1);
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
        order.push(child);
      }
    }
  }
  return { order, incoming };
}

/** A `CostFactor` describing a node's base charge. */
function baseFactor(node: PlannedNode, base: bigint): CostFactor {
  return {
    kind: 'base',
    label: `base(${node.field})`,
    value: saturate(base),
    valueExact: formatExact(base),
    sourceFragment: node.sourceFragments[0],
  };
}

/** A `CostFactor` describing a list-length multiplier. */
function lengthFactor(node: PlannedNode, length: bigint, parameter: ParameterUse): CostFactor {
  return {
    kind: 'length',
    label: `length(${node.field}.${parameter.argument})`,
    value: saturate(length),
    valueExact: formatExact(length),
    sourceFragment: parameter.sourceFragment,
    argument: parameter.argument,
    fromDefault: parameter.source === 'default',
  };
}

/** Convert a folded node into a public `CostStep`. */
function toStep(
  node: PlannedNode,
  cost: NodeCost,
  incoming: Map<PlannedNode, number>,
  weights: Map<PlannedNode, bigint>,
  idOf: (node: PlannedNode) => string,
): CostStep {
  const factors: CostFactor[] = [baseFactor(node, cost.base)];
  if (cost.kind === 'list' && cost.parameter !== undefined) {
    factors.push(lengthFactor(node, cost.multiplier, cost.parameter));
  }
  const weight = weights.get(node) ?? 0n;
  return {
    id: idOf(node),
    kind: cost.kind,
    path: node.path,
    field: node.field,
    responseKey: node.responseKey,
    sourceFragments: node.sourceFragments,
    factors,
    baseCost: saturate(cost.base),
    baseCostExact: formatExact(cost.base),
    multiplier: saturate(cost.multiplier),
    multiplierExact: formatExact(cost.multiplier),
    children: node.children.map(idOf),
    childrenSubtotal: saturate(cost.childrenSubtotal),
    childrenSubtotalExact: formatExact(cost.childrenSubtotal),
    subtotal: saturate(cost.subtotal),
    subtotalExact: formatExact(cost.subtotal),
    exact: isExact(cost.subtotal),
    shared: (incoming.get(node) ?? 0) > 1,
    occurrences: incoming.get(node) ?? 0,
    occurrenceWeightExact: formatExact(weight),
    parameter: cost.parameter,
    expansion: saturate(cost.expansion),
    expansionExact: formatExact(cost.expansion),
  };
}

/**
 * Descend from the root along the branch whose cost dominates at each level,
 * collecting the list-length multipliers that drove the growth.
 *
 * At an object the largest child wins; at a list the multiplier is common to
 * all children, so the largest child again wins. The chain is therefore the
 * "关键乘数路径" behind an over-budget total.
 */
function dominantChain(
  root: PlannedRoot,
  memo: Map<PlannedNode, NodeCost>,
  idOf: (node: PlannedNode) => string,
): CostChain {
  const factors: CostFactor[] = [];
  const parameters: ParameterUse[] = [];
  const sourceFragments: string[] = [];
  const stepIds: string[] = [];
  let combined = 1n;
  let current: readonly PlannedNode[] = root.children;
  let endpoint: NodeCost | undefined;

  while (current.length > 0) {
    let best: PlannedNode | undefined;
    let bestCost: NodeCost | undefined;
    for (const child of current) {
      const cost = memo.get(child);
      if (cost === undefined) continue;
      if (bestCost === undefined || cost.subtotal > bestCost.subtotal) {
        best = child;
        bestCost = cost;
      }
    }
    if (best === undefined || bestCost === undefined) break;

    stepIds.push(idOf(best));
    for (const fragment of best.sourceFragments) {
      if (!sourceFragments.includes(fragment)) sourceFragments.push(fragment);
    }
    if (bestCost.kind === 'list' && bestCost.parameter !== undefined) {
      factors.push(lengthFactor(best, bestCost.multiplier, bestCost.parameter));
      parameters.push(bestCost.parameter);
      combined *= bestCost.multiplier;
    }
    endpoint = bestCost;
    current = best.children;
  }

  return {
    factors,
    parameters,
    sourceFragments,
    combinedMultiplierExact: formatExact(combined),
    subtotalExact: endpoint === undefined ? '0' : formatExact(endpoint.subtotal),
    stepIds,
  };
}

/**
 * Compute, for every planned node, the exact worst-case number of times its
 * field is read in the expanded response tree.
 *
 * The walk runs over the *merged* DAG in breadth-first order, so a node is
 * only ever reached after every one of its parents' weights is known.
 *
 * - A root child starts at weight 1.
 * - Crossing an object edge leaves the weight unchanged.
 * - Crossing a list edge multiplies the parent's weight by that list's
 *   resolved length upper bound.
 * - A node reached through several edges (a shared fragment body, or several
 *   aliased parents) sums the weights carried by every edge.
 *
 * Same-object merging happens in the planner: a fragment spread and a direct
 * selection that hit the same execution item are one node with one incoming
 * edge, so the item counts exactly once.
 */
function computeOccurrenceWeights(
  root: PlannedRoot,
  order: readonly PlannedNode[],
  memo: Map<PlannedNode, NodeCost>,
): Map<PlannedNode, bigint> {
  const weights = new Map<PlannedNode, bigint>();
  for (const child of root.children) {
    weights.set(child, (weights.get(child) ?? 0n) + 1n);
  }
  for (const node of order) {
    const ownWeight = weights.get(node) ?? 0n;
    const cost = memo.get(node);
    const multiplier = cost?.kind === 'list' ? cost.multiplier : 1n;
    const childWeight = ownWeight * multiplier;
    for (const child of node.children) {
      weights.set(child, (weights.get(child) ?? 0n) + childWeight);
    }
  }
  return weights;
}

/**
 * Fold the per-node occurrence weights into per-downstream-service worst-case
 * costs, using the exact same list lengths and integer rules as the total.
 *
 * Each node contributes `baseCost × occurrenceWeight` to the bucket named by
 * its field description's `service`; fields without an owner go into the
 * unattributed bucket. Summing every bucket re-derives the request total.
 */
function computeServiceCosts(args: {
  readonly order: readonly PlannedNode[];
  readonly fields: FieldDescriptions;
  readonly memo: Map<PlannedNode, NodeCost>;
  readonly weights: Map<PlannedNode, bigint>;
  readonly idOf: (node: PlannedNode) => string;
}): ServiceCostBreakdown {
  const buckets = new Map<string, { total: bigint; items: ServiceCostItem[] }>();
  const unattributedItems: ServiceCostItem[] = [];
  let unattributedTotal = 0n;

  for (const node of args.order) {
    const cost = args.memo.get(node)!;
    const weight = args.weights.get(node) ?? 0n;
    const contribution = cost.base * weight;
    const item: ServiceCostItem = {
      stepId: args.idOf(node),
      path: node.path,
      field: node.field,
      responseKey: node.responseKey,
      sourceFragments: node.sourceFragments,
      baseCostExact: formatExact(cost.base),
      occurrenceWeightExact: formatExact(weight),
      contributionExact: formatExact(contribution),
    };
    const owner = args.fields[node.field]?.service;
    if (owner === undefined) {
      unattributedItems.push(item);
      unattributedTotal += contribution;
      continue;
    }
    const bucket = buckets.get(owner);
    if (bucket === undefined) {
      buckets.set(owner, { total: contribution, items: [item] });
    } else {
      bucket.total += contribution;
      bucket.items.push(item);
    }
  }

  const services: ServiceCost[] = [...buckets.keys()]
    .sort()
    .map((service) => {
      const bucket = buckets.get(service)!;
      return {
        service,
        totalExact: formatExact(bucket.total),
        total: saturate(bucket.total),
        exact: isExact(bucket.total),
        items: bucket.items,
      };
    });

  const unattributed: UnattributedServiceCost = {
    totalExact: formatExact(unattributedTotal),
    total: saturate(unattributedTotal),
    exact: isExact(unattributedTotal),
    items: unattributedItems,
  };

  return { services, unattributed };
}

/** Fold the whole plan into a public cost breakdown. */
export function computeCost(args: {
  readonly root: PlannedRoot;
  readonly fields: FieldDescriptions;
  readonly variables: VariableBindings;
}): CostBreakdown {
  const { order, incoming } = collectGraph(args.root);
  const memo = new Map<PlannedNode, NodeCost>();

  let total = 0n;
  let expanded = 0n;
  for (const child of args.root.children) {
    const cost = foldNode(child, args.fields, args.variables, memo);
    total += cost.subtotal;
    expanded += cost.expansion;
  }

  const ids = new Map<PlannedNode, string>();
  for (let i = 0; i < order.length; i += 1) ids.set(order[i], `n${i}`);
  const idOf = (node: PlannedNode): string => ids.get(node) ?? 'n?';

  const parameters: ParameterUse[] = [];
  for (const node of order) {
    const cost = memo.get(node);
    if (cost?.kind === 'list' && cost.parameter !== undefined) parameters.push(cost.parameter);
  }

  // Occurrence weights over the merged DAG drive both the per-step evidence and
  // the per-service accounting, so both surfaces share one exact derivation.
  const weights = computeOccurrenceWeights(args.root, order, memo);

  const steps: CostStep[] = order.map((node) => {
    const cost = memo.get(node)!;
    return toStep(node, cost, incoming, weights, idOf);
  });

  const serviceCosts = computeServiceCosts({
    order,
    fields: args.fields,
    memo,
    weights,
    idOf,
  });

  const rootStep: CostStep = {
    id: 'root',
    kind: 'root',
    path: '',
    field: '<root>',
    responseKey: '<root>',
    sourceFragments: [],
    factors: [{ kind: 'root', label: 'root', value: 1, valueExact: '1' }],
    baseCost: 0,
    baseCostExact: '0',
    multiplier: 1,
    multiplierExact: '1',
    children: args.root.children.map(idOf),
    childrenSubtotal: saturate(total),
    childrenSubtotalExact: formatExact(total),
    subtotal: saturate(total),
    subtotalExact: formatExact(total),
    exact: isExact(total),
    shared: false,
    occurrences: 0,
    occurrenceWeightExact: '0',
    expansion: saturate(expanded),
    expansionExact: formatExact(expanded),
  };

  return {
    rootId: 'root',
    steps: [rootStep, ...steps],
    total: saturate(total),
    totalExact: formatExact(total),
    exact: isExact(total),
    parameters,
    dominant: dominantChain(args.root, memo, idOf),
    expandedSelections: saturate(expanded),
    expandedSelectionsExact: formatExact(expanded),
    serviceCosts,
  };
}

/** The outcome of auditing a breakdown against its own reconstruction rule. */
export interface AuditResult {
  readonly ok: boolean;
  readonly problems: readonly string[];
}

/**
 * Independently re-derive every step subtotal and the total from the
 * decomposition alone. This is the reviewability check: given the steps, the
 * numbers must reconstruct exactly, with no reliance on the fields map.
 */
export function auditBreakdown(breakdown: CostBreakdown): AuditResult {
  const byId = new Map<string, CostStep>();
  const problems: string[] = [];
  for (const step of breakdown.steps) {
    if (byId.has(step.id)) {
      problems.push(`duplicate step id "${step.id}"`);
      continue;
    }
    byId.set(step.id, step);
  }

  const computed = new Map<string, bigint>();
  const compute = (id: string, stack: Set<string>): bigint | undefined => {
    const cachedValue = computed.get(id);
    if (cachedValue !== undefined) return cachedValue;
    const step = byId.get(id);
    if (step === undefined) {
      problems.push(`missing step "${id}"`);
      return undefined;
    }
    if (stack.has(id)) {
      problems.push(`cycle through step "${id}"`);
      return undefined;
    }
    stack.add(id);
    let childrenSubtotal = 0n;
    for (const childId of step.children) {
      const childValue = compute(childId, stack);
      if (childValue === undefined) return undefined;
      childrenSubtotal += childValue;
    }
    stack.delete(id);

    let base: bigint;
    let multiplier: bigint;
    let subtotal: bigint;
    let recordedChildren: bigint;
    try {
      base = BigInt(step.baseCostExact);
      multiplier = BigInt(step.multiplierExact);
      subtotal = BigInt(step.subtotalExact);
      recordedChildren = BigInt(step.childrenSubtotalExact);
    } catch {
      problems.push(`step "${id}" has a non-integer numeric field`);
      return undefined;
    }
    if (childrenSubtotal !== recordedChildren) {
      problems.push(
        `step "${id}" childrenSubtotal ${formatExact(childrenSubtotal)} ` +
          `!= recorded ${step.childrenSubtotalExact}`,
      );
    }

    let rebuilt: bigint;
    switch (step.kind) {
      case 'root':
        rebuilt = childrenSubtotal;
        break;
      case 'scalar':
        if (childrenSubtotal !== 0n) {
          problems.push(`scalar step "${id}" has a non-zero childrenSubtotal`);
        }
        rebuilt = base;
        break;
      case 'object':
        rebuilt = base + childrenSubtotal;
        break;
      case 'list':
        rebuilt = base + multiplier * childrenSubtotal;
        break;
      default:
        problems.push(`step "${id}" has unknown kind "${String(step.kind)}"`);
        return undefined;
    }
    if (rebuilt !== subtotal) {
      problems.push(`step "${id}" subtotal ${formatExact(rebuilt)} != recorded ${step.subtotalExact}`);
    }
    computed.set(id, subtotal);
    return subtotal;
  };

  if (!byId.has(breakdown.rootId)) {
    return { ok: false, problems: [`missing root step "${breakdown.rootId}"`] };
  }
  const rebuiltRoot = compute(breakdown.rootId, new Set());
  let recordedRoot: bigint | undefined;
  try {
    recordedRoot = BigInt(breakdown.totalExact);
  } catch {
    problems.push('breakdown has a non-integer totalExact');
  }
  if (rebuiltRoot !== undefined && recordedRoot !== undefined && rebuiltRoot !== recordedRoot) {
    problems.push(
      `root subtotal ${formatExact(rebuiltRoot)} != breakdown total ${breakdown.totalExact}`,
    );
  }

  return { ok: problems.length === 0, problems };
}

/**
 * Independently re-derive the per-service accounting from the decomposition
 * alone, with no access to the field map or the original selection.
 *
 * The reviewer can reconstruct the occurrence weights purely from the steps:
 * root children start at weight 1, object edges preserve the weight, list
 * edges multiply by the recorded multiplier, and shared nodes sum every
 * incoming edge. Every service item must then satisfy
 * `contribution = baseCost × occurrenceWeight`, each service total must equal
 * the sum of its items, and the service totals together with the
 * unattributed total must re-derive the request-wide total.
 */
export function auditServiceCosts(breakdown: CostBreakdown): AuditResult {
  const problems: string[] = [];
  const byId = new Map<string, CostStep>();
  for (const step of breakdown.steps) {
    if (byId.has(step.id)) {
      problems.push(`duplicate step id "${step.id}"`);
      continue;
    }
    byId.set(step.id, step);
  }

  const root = byId.get(breakdown.rootId);
  if (root === undefined) {
    return { ok: false, problems: [`missing root step "${breakdown.rootId}"`] };
  }

  // Re-walk the step DAG in its recorded (breadth-first) order. Steps after
  // the root are ordered parents-before-children, matching collectGraph.
  const weights = new Map<string, bigint>();
  for (const childId of root.children) {
    weights.set(childId, (weights.get(childId) ?? 0n) + 1n);
  }
  for (const step of breakdown.steps) {
    if (step.id === breakdown.rootId) continue;
    const ownWeight = weights.get(step.id) ?? 0n;
    let multiplier: bigint;
    try {
      multiplier = BigInt(step.multiplierExact);
    } catch {
      problems.push(`step "${step.id}" has a non-integer multiplierExact`);
      continue;
    }
    const childWeight = ownWeight * multiplier;
    for (const childId of step.children) {
      weights.set(childId, (weights.get(childId) ?? 0n) + childWeight);
    }
  }

  // Cross-check the per-step occurrence evidence recorded on the steps.
  for (const step of breakdown.steps) {
    if (step.id === breakdown.rootId) continue;
    const expected = weights.get(step.id) ?? 0n;
    if (step.occurrenceWeightExact !== formatExact(expected)) {
      problems.push(
        `step "${step.id}" occurrenceWeightExact ${step.occurrenceWeightExact} ` +
          `!= re-derived ${formatExact(expected)}`,
      );
    }
  }

  const checkItems = (items: readonly ServiceCostItem[], label: string): bigint => {
    let sum = 0n;
    const seenSteps = new Set<string>();
    for (const item of items) {
      if (seenSteps.has(item.stepId)) {
        problems.push(`${label} lists step "${item.stepId}" more than once`);
      }
      seenSteps.add(item.stepId);
      const step = byId.get(item.stepId);
      if (step === undefined) {
        problems.push(`${label} item references missing step "${item.stepId}"`);
        continue;
      }
      let base: bigint;
      let weight: bigint;
      let recorded: bigint;
      try {
        base = BigInt(item.baseCostExact);
        weight = BigInt(item.occurrenceWeightExact);
        recorded = BigInt(item.contributionExact);
      } catch {
        problems.push(`${label} item at "${item.path}" has a non-integer numeric field`);
        continue;
      }
      if (item.baseCostExact !== step.baseCostExact) {
        problems.push(
          `${label} item at "${item.path}" baseCostExact ${item.baseCostExact} ` +
            `!= step ${step.baseCostExact}`,
        );
      }
      if (item.occurrenceWeightExact !== step.occurrenceWeightExact) {
        problems.push(
          `${label} item at "${item.path}" occurrenceWeightExact disagrees with its step`,
        );
      }
      const rebuilt = base * weight;
      if (rebuilt !== recorded) {
        problems.push(
          `${label} item at "${item.path}" contribution ${formatExact(rebuilt)} ` +
            `!= recorded ${item.contributionExact}`,
        );
      }
      sum += recorded;
    }
    return sum;
  };

  let grandTotal = 0n;
  const namedServices = new Set<string>();
  for (const service of breakdown.serviceCosts.services) {
    if (namedServices.has(service.service)) {
      problems.push(`service "${service.service}" is listed more than once`);
    }
    namedServices.add(service.service);
    const rebuilt = checkItems(service.items, `service "${service.service}"`);
    if (rebuilt !== BigInt(service.totalExact)) {
      problems.push(
        `service "${service.service}" total ${service.totalExact} ` +
          `!= sum of items ${formatExact(rebuilt)}`,
      );
    }
    grandTotal += BigInt(service.totalExact);
  }

  const unattributedRebuilt = checkItems(
    breakdown.serviceCosts.unattributed.items,
    'unattributed',
  );
  if (unattributedRebuilt !== BigInt(breakdown.serviceCosts.unattributed.totalExact)) {
    problems.push(
      `unattributed total ${breakdown.serviceCosts.unattributed.totalExact} ` +
        `!= sum of items ${formatExact(unattributedRebuilt)}`,
    );
  }
  grandTotal += BigInt(breakdown.serviceCosts.unattributed.totalExact);

  // Every real step must appear in exactly one service or the unattributed
  // bucket, and the buckets together must re-derive the request-wide total.
  const coveredSteps = new Set<string>();
  for (const service of breakdown.serviceCosts.services) {
    for (const item of service.items) coveredSteps.add(item.stepId);
  }
  for (const item of breakdown.serviceCosts.unattributed.items) coveredSteps.add(item.stepId);
  for (const step of breakdown.steps) {
    if (step.id === breakdown.rootId) continue;
    if (!coveredSteps.has(step.id)) {
      problems.push(`step "${step.id}" is missing from the per-service accounting`);
    }
  }

  if (grandTotal !== BigInt(breakdown.totalExact)) {
    problems.push(
      `service totals ${formatExact(grandTotal)} != breakdown total ${breakdown.totalExact}`,
    );
  }

  return { ok: problems.length === 0, problems };
}
