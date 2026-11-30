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
  if (type.kind === 'scalar' || type.kind === 'object') return undefined;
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
  idOf: (node: PlannedNode) => string,
): CostStep {
  const factors: CostFactor[] = [baseFactor(node, cost.base)];
  if (cost.kind === 'list' && cost.parameter !== undefined) {
    factors.push(lengthFactor(node, cost.multiplier, cost.parameter));
  }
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

  const steps: CostStep[] = order.map((node) => {
    const cost = memo.get(node)!;
    return toStep(node, cost, incoming, idOf);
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
