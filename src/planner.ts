/**
 * Selection planning: fragment resolution, condition filtering, and
 * same-object selection merging into a shared DAG.
 *
 * Three properties matter for admission:
 *
 * 1. Fragment spreads are expanded and *shared*. A fragment body spread at
 *    many points is planned once; every spread returns the same node objects.
 *    A reuse graph therefore never materialises an exponential tree, and
 *    its cost can be folded exactly in polynomial time.
 * 2. Conditions are evaluated after variables bind; a suppressed node never
 *    contributes a node, an argument, or a length parameter.
 * 3. Selections under the same object with the same response key, field, and
 *    arguments merge their sub-selections. Same response key with a different
 *    meaning is rejected. Different aliases are different response keys and
 *    stay separate.
 *
 * All anticipated failures raise `AdmissionError` with a structured rejection.
 */

import type {
  FragmentDefinition,
  SelectionArguments,
  SelectionNode,
  VariableBindings,
  FieldDescriptions,
} from './types.ts';
import { AdmissionError } from './errors.ts';
import { hasBinding, isVariableReference, nodeIsIncluded, valueTypeTag } from './conditions.ts';

/** Canonical identity of a selection: response key + field + resolved args. */
interface SelectionIdentity {
  readonly responseKey: string;
  readonly field: string;
  /** Canonical argv string; empty when the selection carries no arguments. */
  readonly argumentsKey: string;
}

/** One planned selection node. Children form a DAG. */
export interface PlannedNode {
  /** Unique id assigned on creation; distinct objects get distinct ids. */
  readonly uid: number;
  /** Identity slug used for same-object merging. */
  readonly identityId: string;
  readonly identity: SelectionIdentity;
  readonly field: string;
  readonly alias: string | undefined;
  readonly responseKey: string;
  /** Raw arguments as written (the first occurrence, for reporting). */
  readonly arguments: SelectionArguments | undefined;
  readonly children: readonly PlannedNode[];
  /** Fragment body that directly contains this field selection, if any. */
  readonly sourceFragments: readonly string[];
  /** Request-level response-key path of the first occurrence. */
  readonly path: string;
}

/** The planned root: a synthetic selection-set containing the top fields. */
export interface PlannedRoot {
  readonly children: readonly PlannedNode[];
}

interface FragmentBody {
  children?: readonly PlannedNode[];
  planning: boolean;
}

interface PlannerState {
  readonly fragments: ReadonlyMap<string, FragmentDefinition>;
  readonly fields: FieldDescriptions;
  readonly variables: VariableBindings;
  readonly fragmentBodies: Map<string, FragmentBody>;
  readonly activeFragments: string[];
  nextUid: number;
}

function makeIdentityId(identity: SelectionIdentity): string {
  return `${identity.field}\u0000${identity.responseKey}\u0000${identity.argumentsKey}`;
}

/** Join a response-key path segment onto an optional parent path. */
function joinPath(parent: string, segment: string): string {
  return parent === '' ? segment : `${parent}.${segment}`;
}

/**
 * Canonicalise arguments after variable substitution, so identity matching is
 * type-aware and order-independent. Two selections written differently
 * (literal vs bound variable) merge only when they resolve to the same value;
 * an unbound variable renders as a distinct token and never merges with a
 * literal.
 */
function canonicalArguments(node: SelectionNode, variables: VariableBindings): string {
  const bag = node.arguments;
  if (bag === undefined) return '';
  const names = Object.keys(bag).sort();
  if (names.length === 0) return '';
  const parts: string[] = [];
  for (const name of names) {
    const raw = bag[name];
    let rendered: string;
    if (isVariableReference(raw)) {
      const variable = raw.$var;
      if (hasBinding(variables, variable)) {
        const value = variables[variable];
        rendered = `${valueTypeTag(value)}:${JSON.stringify(value)}`;
      } else {
        rendered = `unbound:${JSON.stringify(variable)}`;
      }
    } else {
      rendered = `${valueTypeTag(raw)}:${JSON.stringify(raw)}`;
    }
    parts.push(`${JSON.stringify(name)}=${rendered}`);
  }
  return parts.join(',');
}

/** Validate a node's structural shape before planning it. */
function validateNodeStructure(node: SelectionNode, path: string): void {
  if (node === null || typeof node !== 'object') {
    throw new AdmissionError({
      code: 'INVALID_SELECTION',
      message: 'selection node must be an object',
      path,
    });
  }
  if (node.fragment !== undefined) {
    if (typeof node.fragment !== 'string' || node.fragment.length === 0) {
      throw new AdmissionError({
        code: 'INVALID_SELECTION',
        message: 'a fragment spread must name a non-empty fragment',
        path,
      });
    }
    if (node.field !== undefined || node.alias !== undefined || node.arguments !== undefined) {
      throw new AdmissionError({
        code: 'INVALID_SELECTION',
        message: `fragment spread "${node.fragment}" must not carry field, alias, or arguments`,
        fragments: [node.fragment],
        path,
      });
    }
    if (node.children !== undefined && node.children.length > 0) {
      throw new AdmissionError({
        code: 'INVALID_SELECTION',
        message: `fragment spread "${node.fragment}" must not carry children`,
        fragments: [node.fragment],
        path,
      });
    }
    return;
  }
  if (node.field === undefined) {
    if (node.alias !== undefined) {
      throw new AdmissionError({
        code: 'INVALID_SELECTION',
        message: 'a container node (no field) must not carry an alias',
        path,
      });
    }
    if (node.arguments !== undefined && Object.keys(node.arguments).length > 0) {
      throw new AdmissionError({
        code: 'INVALID_SELECTION',
        message: 'a container node (no field) must not carry arguments',
        path,
      });
    }
    return;
  }
  if (typeof node.field !== 'string' || node.field.length === 0) {
    throw new AdmissionError({
      code: 'INVALID_SELECTION',
      message: 'field name must be a non-empty string',
      path,
    });
  }
  if (node.alias !== undefined && (typeof node.alias !== 'string' || node.alias.length === 0)) {
    throw new AdmissionError({
      code: 'INVALID_SELECTION',
      message: `field "${node.field}" has an invalid alias`,
      path,
    });
  }
}

/**
 * Expand one selection node into zero or more planned nodes.
 *
 * `ownerFragment` is the fragment whose body directly contains this selection
 * (undefined at the root). It is stable under sharing, so provenance does not
 * depend on the call site.
 */
function planNode(
  node: SelectionNode,
  state: PlannerState,
  path: string,
  ownerFragment: string | undefined,
): readonly PlannedNode[] {
  validateNodeStructure(node, path);

  // Conditions apply on the node as written, before fragments are resolved and
  // before arguments are consulted. A suppressed node contributes nothing.
  if (!nodeIsIncluded(node, state.variables)) {
    return [];
  }

  if (node.fragment !== undefined) {
    // A spread is not a field; its body's children are inlined here.
    return planFragmentBody(node.fragment, state, path);
  }

  if (node.field === undefined) {
    // Pure container: inline its children under the same owner.
    return planChildren(node.children ?? [], state, path, ownerFragment);
  }

  const field = node.field;
  if (!Object.prototype.hasOwnProperty.call(state.fields, field)) {
    throw new AdmissionError({
      code: 'UNKNOWN_FIELD',
      message: `field "${field}" has no description in the service field map`,
      path: joinPath(path, node.alias ?? field),
      sourceFragments: ownerFragment === undefined ? [] : [ownerFragment],
    });
  }

  const responseKey = node.alias ?? field;
  const argsKey = canonicalArguments(node, state.variables);
  const identity: SelectionIdentity = {
    responseKey,
    field,
    argumentsKey: argsKey,
  };
  const identityId = makeIdentityId(identity);

  const children = planChildren(
    node.children ?? [],
    state,
    joinPath(path, responseKey),
    ownerFragment,
  );

  const sources = ownerFragment === undefined ? [] : [ownerFragment];
  return [
    {
      uid: state.nextUid++,
      identityId,
      identity,
      field,
      alias: node.alias,
      responseKey,
      arguments: node.arguments,
      children,
      sourceFragments: sources,
      path: joinPath(path, responseKey),
    },
  ];
}

/** Expand and merge a selection set. */
function planChildren(
  children: readonly SelectionNode[],
  state: PlannerState,
  path: string,
  ownerFragment: string | undefined,
): readonly PlannedNode[] {
  const lists: PlannedNode[][] = [];
  for (const child of children) {
    lists.push([...planNode(child, state, path, ownerFragment)]);
  }
  return mergePlannedLists(lists, state, path);
}

/**
 * Merge planned selections that share an identity under one object, and reject
 * response keys that are reused with a different meaning.
 *
 * Every input list is one occurrence context (a spread, a sibling, a container).
 * Repeated occurrences of the same identity collapse to a single node whose
 * sub-selections are the union of all occurrences, recursively merged.
 */
function mergePlannedLists(
  lists: readonly (readonly PlannedNode[])[],
  state: PlannerState,
  path: string,
): readonly PlannedNode[] {
  const groups = new Map<string, { identityId: string; nodes: PlannedNode[] }>();
  const responseKeyToIdentity = new Map<string, string>();
  const order: string[] = [];

  for (const list of lists) {
    for (const node of list) {
      const seen = responseKeyToIdentity.get(node.responseKey);
      if (seen !== undefined && seen !== node.identityId) {
        throw new AdmissionError({
          code: 'DUPLICATE_RESPONSE_KEY_CONFLICT',
          message:
            `response key "${node.responseKey}" is selected twice with different ` +
            `fields or arguments; one response object cannot emit it with two meanings`,
          path: joinPath(path, node.responseKey),
          sourceFragments: node.sourceFragments,
        });
      }
      responseKeyToIdentity.set(node.responseKey, node.identityId);
      let group = groups.get(node.identityId);
      if (group === undefined) {
        group = { identityId: node.identityId, nodes: [] };
        groups.set(node.identityId, group);
        order.push(node.identityId);
      }
      group.nodes.push(node);
    }
  }

  const out: PlannedNode[] = [];
  for (const identityId of order) {
    const group = groups.get(identityId)!;
    if (group.nodes.length === 1) {
      out.push(group.nodes[0]);
    } else {
      out.push(mergeGroup(group.nodes, state));
    }
  }
  return out;
}

/** Merge one group of same-identity occurrences into a single node. */
function mergeGroup(nodes: readonly PlannedNode[], state: PlannerState): PlannedNode {
  const first = nodes[0];
  const mergedChildren = mergePlannedLists(
    nodes.map((node) => node.children),
    state,
    first.path,
  );
  const sources = new Set<string>();
  for (const node of nodes) for (const source of node.sourceFragments) sources.add(source);
  return {
    uid: state.nextUid++,
    identityId: first.identityId,
    identity: first.identity,
    field: first.field,
    alias: first.alias,
    responseKey: first.responseKey,
    arguments: first.arguments,
    children: mergedChildren,
    sourceFragments: [...sources].sort(),
    path: first.path,
  };
}

/**
 * Plan a named fragment body, memoised across every spread.
 *
 * Cycles are detected here, before any cost is computed, and unknown names are
 * rejected. The returned children are shared by all spreads: this is what keeps
 * a reuse graph from materialising an exponential response tree.
 */
function planFragmentBody(
  name: string,
  state: PlannerState,
  path: string,
): readonly PlannedNode[] {
  const existing = state.fragmentBodies.get(name);
  if (existing !== undefined) {
    if (existing.planning) {
      const cycle = [...state.activeFragments, name];
      throw new AdmissionError({
        code: 'FRAGMENT_CYCLE',
        message: `fragment cycle detected: ${cycle.join(' -> ')}`,
        fragments: cycle,
        path,
      });
    }
    if (existing.children !== undefined) return existing.children;
  }

  const definition = state.fragments.get(name);
  if (definition === undefined) {
    throw new AdmissionError({
      code: 'UNKNOWN_FRAGMENT',
      message: `unknown fragment "${name}"`,
      fragments: [name],
      path,
    });
  }

  const body: FragmentBody = { planning: true };
  state.fragmentBodies.set(name, body);
  state.activeFragments.push(name);
  let children: readonly PlannedNode[];
  try {
    children = planChildren(definition.children, state, path, name);
  } finally {
    state.activeFragments.pop();
  }
  body.planning = false;
  body.children = children;
  return children;
}

/** Plan a whole selection tree into a shared DAG. */
export function planSelection(args: {
  readonly selection: SelectionNode;
  readonly fragments: readonly FragmentDefinition[];
  readonly variables: VariableBindings;
  readonly fields: FieldDescriptions;
}): PlannedRoot {
  const fragmentMap = new Map<string, FragmentDefinition>();
  for (let i = 0; i < args.fragments.length; i += 1) {
    const fragment = args.fragments[i];
    if (fragment === null || typeof fragment !== 'object') {
      throw new AdmissionError({
        code: 'INVALID_SELECTION',
        message: `fragment definition at index ${i} must be an object`,
      });
    }
    if (typeof fragment.name !== 'string' || fragment.name.length === 0) {
      throw new AdmissionError({
        code: 'INVALID_SELECTION',
        message: `fragment definition at index ${i} must have a non-empty name`,
      });
    }
    if (fragment.children === undefined || !Array.isArray(fragment.children)) {
      throw new AdmissionError({
        code: 'INVALID_SELECTION',
        message: `fragment "${fragment.name}" must declare a children array`,
        fragments: [fragment.name],
      });
    }
    // First definition wins; duplicates must not silently mutate a planned body.
    if (!fragmentMap.has(fragment.name)) fragmentMap.set(fragment.name, fragment);
  }

  const state: PlannerState = {
    fragments: fragmentMap,
    fields: args.fields,
    variables: args.variables,
    fragmentBodies: new Map(),
    activeFragments: [],
    nextUid: 0,
  };

  const rootChildren = planChildren([args.selection], state, '', undefined);
  return { children: rootChildren };
}
