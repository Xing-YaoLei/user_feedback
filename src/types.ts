/**
 * Public type surface for the query-cost admission module.
 *
 * The module answers one question before a request reaches the aggregation
 * service: what is the upper-bound cost of this structured selection tree, and
 * is it within the admitted budget?
 *
 * All contracts are structural and free of side effects, so callers can
 * persist plans, replay admissions, and diff cost decompositions.
 */

/** A literal argument value passed to a field selection. */
export type ArgumentValue = string | number | boolean | null;

/** A reference to a bound variable used as an argument value. */
export interface VariableReference {
  readonly $var: string;
}

/** A raw argument value: either a literal or a variable reference. */
export type ArgumentInput = ArgumentValue | VariableReference;

/** Arguments are a flat, string-keyed bag of raw values. */
export type SelectionArguments = Readonly<Record<string, ArgumentInput>>;

/**
 * A condition is only meaningful once a variable is bound; `variable` names
 * the binding and `equals` is the value the binding must take for the
 * condition to hold.
 */
export interface Condition {
  readonly variable: string;
  readonly equals: ArgumentValue;
}

/**
 * A structured selection tree node.
 *
 * - `field` is the service field name being selected.
 * - `alias` is the response key the field is emitted under; when absent the
 *   response key defaults to `field`.
 * - `arguments` are raw values for this field, used for list length bounds and
 *   for selection identity.
 * - `include` / `skip` are conditions evaluated after variables are bound;
 *   only an included node contributes cost.
 * - `fragment` names a fragment to spread. A spread may carry conditions but
 *   no field, alias, arguments, or children.
 * - `children` is the nested selection set for object and object-list fields.
 *
 * A node with neither `field` nor `fragment` is a pure selection-set
 * container; its children are inlined. Containers are meaningful at the
 * request root and as fragment bodies.
 */
export interface SelectionNode {
  readonly field?: string;
  readonly alias?: string;
  readonly arguments?: SelectionArguments;
  readonly include?: Condition;
  readonly skip?: Condition;
  readonly fragment?: string;
  readonly children?: readonly SelectionNode[];
}

/** A named fragment: a selection set that can be spread by name. */
export interface FragmentDefinition {
  readonly name: string;
  readonly children: readonly SelectionNode[];
}

/** A scalar-type field description. */
export interface ScalarTypeDescription {
  readonly kind: 'scalar';
}

/** An object-type field description. */
export interface ObjectTypeDescription {
  readonly kind: 'object';
}

/** A list-of-objects field description. */
export interface ListTypeDescription {
  readonly kind: 'list';
  /** The element type. Per the service contract this is an object. */
  readonly of: ObjectTypeDescription;
  /** The name of the argument that carries the requested list length. */
  readonly lengthArgument: string;
  /** The declared default length used when the argument is not supplied. */
  readonly defaultLength?: number;
  /** Inclusive legal minimum for the requested length. */
  readonly minLength: number;
  /** Inclusive legal maximum for the requested length. */
  readonly maxLength: number;
}

/** Any field type description. */
export type TypeDescription =
  | ScalarTypeDescription
  | ObjectTypeDescription
  | ListTypeDescription;

/**
 * The description attached to every selectable field. `baseCost` is the fixed
 * per-selection charge; `type` says whether sub-selections are priced once
 * (`object`) or once per list element (`list`).
 *
 * `service` optionally names the downstream service that owns and serves the
 * field. When present, every worst-case read of the field is also booked
 * against that service in addition to the request-wide total. Fields without
 * an owner remain in the unattributed bucket.
 */
export interface FieldDescription {
  /** Non-negative integer; use a `bigint` when it exceeds the safe range. */
  readonly baseCost: number | bigint;
  readonly type: TypeDescription;
  /**
   * Optional owning downstream service. Must be a non-empty string when
   * supplied; per-service budgets are keyed by this name.
   */
  readonly service?: string;
}

/** A map from service field name to its description. */
export type FieldDescriptions = Readonly<Record<string, FieldDescription>>;

/** Variable bindings are a flat bag of literals, keyed by variable name. */
export type VariableBindings = Readonly<Record<string, ArgumentValue>>;

/** The full admission request. */
export interface AdmissionRequest {
  readonly selection: SelectionNode;
  readonly fragments?: readonly FragmentDefinition[];
  readonly variables?: VariableBindings;
  readonly fields: FieldDescriptions;
  /**
   * Optional upper budget; when supplied, admission rejects costs above it.
   * Accepts an exact `bigint` or a non-negative safe-integer `number`.
   */
  readonly maxCost?: number | bigint;
  /**
   * Optional per-downstream-service worst-case budgets, keyed by the
   * `service` names declared on the field descriptions. Each value accepts an
   * exact `bigint` or a non-negative safe-integer `number`, exactly like
   * `maxCost`. A request may supply this with or without `maxCost`; callers
   * that only supply `maxCost` keep using the original entry point unchanged.
   */
  readonly serviceBudgets?: Readonly<Record<string, number | bigint>>;
}

/**
 * How a factor contributes to the cost it explains.
 *
 * - `base`: the fixed charge of a field (additive within its node).
 * - `length`: a list-length multiplier applied to the child selection cost.
 * - `root`: the synthetic root of a decomposition.
 */
export type CostFactorKind = 'root' | 'base' | 'length';

/** One labelled factor in a cost decomposition. */
export interface CostFactor {
  readonly kind: CostFactorKind;
  readonly label: string;
  /** The factor's value, saturated outside the safe-integer range. */
  readonly value: number;
  /** Exact decimal form of the factor's value. */
  readonly valueExact: string;
  /** Fragment that directly introduced this factor, if any. */
  readonly sourceFragment?: string;
  /** Argument name that supplied the length, when `kind` is `length`. */
  readonly argument?: string;
  /** Whether the length came from a declared default rather than an argument. */
  readonly fromDefault?: boolean;
}

/** A parameter that actually participated in the cost computation. */
export interface ParameterUse {
  /** Response-key path of the node that used the parameter. */
  readonly path: string;
  readonly field: string;
  readonly argument: string;
  /** The resolved value that participated. */
  readonly value: ArgumentValue;
  /** Variable name, when the argument value came through one. */
  readonly variable?: string;
  readonly source: 'argument' | 'default';
  /** Fragment that directly introduced the field, if any. */
  readonly sourceFragment?: string;
}

/** The kind of a decomposed node; determines how its subtotal is rebuilt. */
export type CostStepKind = 'root' | 'scalar' | 'object' | 'list';

/**
 * One step of the cost decomposition: a distinct selection node.
 *
 * Reconstruction rule, given the `fields` map:
 * - `root`:   `subtotal = childrenSubtotal`
 * - `scalar`: `subtotal = baseCost`
 * - `object`: `subtotal = baseCost + childrenSubtotal`
 * - `list`:   `subtotal = baseCost + multiplier × childrenSubtotal`
 *
 * Selection nodes are shared when the same fragment body is reached from
 * several parents: the step appears once, and every parent that lists it
 * contributes its subtotal afresh. For a list, `multiplier × childrenSubtotal`
 * is charged once per parent occurrence, which is exactly the response-tree
 * upper bound. Repeated selections inside the *same* selection set merge into
 * one step and are therefore charged once.
 */
export interface CostStep {
  /** Stable identifier of this node within the decomposition. */
  readonly id: string;
  /** Kind of node. */
  readonly kind: CostStepKind;
  /** Response-key path of the first occurrence, e.g. `users.firstName`. */
  readonly path: string;
  /** Service field name; `<root>` for the synthetic root. */
  readonly field: string;
  /** Response key (alias or field); `<root>` for the synthetic root. */
  readonly responseKey: string;
  /** Fragments that directly introduced this node (deduplicated, sorted). */
  readonly sourceFragments: readonly string[];
  /** Factors that explain this node's own computation. */
  readonly factors: readonly CostFactor[];
  /** Fixed charge for this node, saturated outside the safe range. */
  readonly baseCost: number;
  readonly baseCostExact: string;
  /** List-length multiplier; `1` for object, scalar, and root nodes. */
  readonly multiplier: number;
  readonly multiplierExact: string;
  /** Ids of the child steps summed under this node. */
  readonly children: readonly string[];
  /** Σ subtotal(children), exact. */
  readonly childrenSubtotal: number;
  readonly childrenSubtotalExact: string;
  /** Upper-bound cost of this node. */
  readonly subtotal: number;
  /** Exact decimal form of this node's subtotal. */
  readonly subtotalExact: string;
  /** Whether `subtotal` is exactly representable. */
  readonly exact: boolean;
  /** Whether this node is referenced by more than one parent. */
  readonly shared: boolean;
  /**
   * Number of distinct parent edges reaching this node in the merged DAG
   * (1 for an unshared node). Same-object merging keeps this at 1, so a
   * shared fragment hit that merged with a direct selection is still a
   * single edge here.
   */
  readonly occurrences: number;
  /**
   * Worst-case number of times this exact selection item is read across the
   * expanded response tree: the sum of every enclosing list-length multiplier
   * along every occurrence path. A merged (single-edge) item counts once;
   * an item reused under distinct lists counts once per weighted occurrence.
   */
  readonly occurrenceWeightExact: string;
  /** The list-length parameter used by this node, when `kind` is `list`. */
  readonly parameter?: ParameterUse;
  /** Worst-case number of response selections rooted here, saturated. */
  readonly expansion: number;
  readonly expansionExact: string;
}

/** A driving factor chain explaining how a cost grew. */
export interface CostChain {
  /** Length multipliers from the outermost dominant node inward. */
  readonly factors: readonly CostFactor[];
  /** List-length parameters that participated in the chain. */
  readonly parameters: readonly ParameterUse[];
  /** Fragments that directly introduced the nodes on the chain. */
  readonly sourceFragments: readonly string[];
  /** Exact product of all chain multipliers (1 when the chain has none). */
  readonly combinedMultiplierExact: string;
  /** Upper-bound cost of the chain's endpoint node. */
  readonly subtotalExact: string;
  /** Ids of the real (non-root) steps on the chain, root-side first. */
  readonly stepIds: readonly string[];
}

/**
 * One selection item's contribution to a single downstream service's
 * worst-case read cost. Every entry uses the same list lengths and exact
 * integer rules as the request-wide total.
 */
export interface ServiceCostItem {
  /** Id of the `CostStep` that owns the field. */
  readonly stepId: string;
  /** Response-key path of the first occurrence. */
  readonly path: string;
  /** Service field name. */
  readonly field: string;
  /** Response key (alias or field). */
  readonly responseKey: string;
  /** Fragments that directly introduced this node (deduplicated, sorted). */
  readonly sourceFragments: readonly string[];
  /** Fixed per-read charge of the field, exact. */
  readonly baseCostExact: string;
  /** Worst-case number of reads of this item, exact. */
  readonly occurrenceWeightExact: string;
  /** Exact contribution: `baseCost × occurrenceWeight`. */
  readonly contributionExact: string;
}

/** The worst-case cost booked against one downstream service. */
export interface ServiceCost {
  /** Owning service name, matching a field description's `service`. */
  readonly service: string;
  /** Exact worst-case cost attributed to this service. */
  readonly totalExact: string;
  /** Saturated display form of `totalExact`. */
  readonly total: number;
  /** Whether `total` is exactly representable. */
  readonly exact: boolean;
  /**
   * Every selection item owned by the service, in decomposition step order.
   * Items whose item-level contribution is zero (a zero base cost, or a path
   * under a zero-length list) are retained so the list reconciles completely.
   */
  readonly items: readonly ServiceCostItem[];
}

/** Cost of fields that declare no owning service. */
export interface UnattributedServiceCost {
  readonly totalExact: string;
  readonly total: number;
  readonly exact: boolean;
  readonly items: readonly ServiceCostItem[];
}

/** Per-service worst-case accounting derived from the merged execution DAG. */
export interface ServiceCostBreakdown {
  /** Services with at least one owned selection item, sorted by name. */
  readonly services: readonly ServiceCost[];
  /** Cost of fields without an owning `service`. */
  readonly unattributed: UnattributedServiceCost;
}

/** The machine-checkable cost decomposition. */
export interface CostBreakdown {
  /** Id of the synthetic root step. */
  readonly rootId: string;
  /** Distinct selection nodes (including the root). */
  readonly steps: readonly CostStep[];
  /** Total upper-bound cost, saturated outside the safe-integer range. */
  readonly total: number;
  /** Exact decimal form of the total. */
  readonly totalExact: string;
  /** Whether the total is exactly representable. */
  readonly exact: boolean;
  /** All list-length parameters that participated, in computation order. */
  readonly parameters: readonly ParameterUse[];
  /** Chain that dominates the total. */
  readonly dominant: CostChain;
  /** Worst-case number of response selections, saturated. */
  readonly expandedSelections: number;
  /** Exact worst-case number of response selections. */
  readonly expandedSelectionsExact: string;
  /**
   * Per-downstream-service worst-case accounting. Always present; when no
   * field declares an owner, every item lands in `serviceCosts.unattributed`.
   */
  readonly serviceCosts: ServiceCostBreakdown;
}

/** Why an admission was rejected. */
export type RejectionCode =
  | 'UNKNOWN_FRAGMENT'
  | 'FRAGMENT_CYCLE'
  | 'INVALID_SELECTION'
  | 'UNKNOWN_FIELD'
  | 'INVALID_FIELD_DESCRIPTION'
  | 'DUPLICATE_RESPONSE_KEY_CONFLICT'
  | 'MISSING_LIST_LENGTH'
  | 'LIST_LENGTH_OUT_OF_RANGE'
  | 'INVALID_BUDGET'
  | 'INVALID_SERVICE_BUDGET'
  | 'COST_EXCEEDED'
  | 'SERVICE_BUDGET_EXCEEDED';

/** A structured rejection carrying machine-consumable detail. */
export interface Rejection {
  readonly code: RejectionCode;
  readonly message: string;
  /** Response-key path at which the failure was recorded, if relevant. */
  readonly path?: string;
  /** Fragment names involved, for fragment and provenance errors. */
  readonly fragments?: readonly string[];
  /** Actual arguments that participated in the failing computation. */
  readonly arguments?: SelectionArguments;
  /** The list-length parameter that failed, when relevant. */
  readonly parameter?: ParameterUse;
  /** List-length parameters that participated in a cost decision. */
  readonly parameters?: readonly ParameterUse[];
  /** Fragments that participated in the failing computation. */
  readonly sourceFragments?: readonly string[];
  /** For `COST_EXCEEDED`: the total that was compared against the budget. */
  readonly total?: number;
  readonly totalExact?: string;
  /** For `COST_EXCEEDED`: the budget that was exceeded. */
  readonly maxCost?: number | bigint;
  readonly maxCostExact?: string;
  /**
   * For `COST_EXCEEDED`: the driving factor chain that explains the blow-up.
   * Length factors keep the actual argument name/value and fragment source.
   */
  readonly multiplierPath?: CostChain;
  /**
   * For `SERVICE_BUDGET_EXCEEDED`: the downstream service whose worst-case
   * cost ran past its own budget.
   */
  readonly service?: string;
  /**
   * For `SERVICE_BUDGET_EXCEEDED`: the exact worst-case cost booked against
   * the service, and the per-service budget it exceeded.
   */
  readonly serviceCostExact?: string;
  readonly serviceBudget?: number | bigint;
  readonly serviceBudgetExact?: string;
  /**
   * For `SERVICE_BUDGET_EXCEEDED`: the selection item that contributed most to
   * the overrun (largest exact item contribution), so the rejection points at
   * the concrete field read that pushed the service over its limit.
   */
  readonly serviceItem?: ServiceCostItem;
}

/** The admission outcome: admitted with a decomposition, or rejected. */
export type AdmissionResult =
  | {
      readonly admitted: true;
      readonly breakdown: CostBreakdown;
      /** The budget that was applied, when one was supplied. */
      readonly maxCost?: number | bigint;
    }
  | {
      readonly admitted: false;
      readonly rejection: Rejection;
      /** The decomposition computed before rejection, when available. */
      readonly breakdown?: CostBreakdown;
      /** The budget that was applied, when one was supplied. */
      readonly maxCost?: number | bigint;
    };
