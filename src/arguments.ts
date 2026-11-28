/**
 * Argument and list-length resolution.
 *
 * Arguments on a selection may be literals or `{ $var }` references. A list
 * field's requested length drives its cost multiplier.
 *
 * Contract rules:
 * - The length comes from the bound argument when present, otherwise from the
 *   field description's declared default.
 * - A missing value (no argument, no binding, no default) is never guessed:
 *   it rejects with MISSING_LIST_LENGTH.
 * - A value outside the declared inclusive range rejects with
 *   LIST_LENGTH_OUT_OF_RANGE.
 * - A value that is not a non-negative integer rejects; a non-integer length
 *   cannot be an upper bound on a response list.
 */

import type {
  ArgumentInput,
  ArgumentValue,
  ListTypeDescription,
  ParameterUse,
  SelectionArguments,
  SelectionNode,
  VariableBindings,
} from './types.ts';
import { hasBinding, isLiteralValue, isVariableReference } from './conditions.ts';
import { AdmissionError } from './errors.ts';

/** An argument after variable substitution, plus its provenance. */
export interface ResolvedArgument {
  /** Whether the argument appeared at all. */
  readonly present: boolean;
  /** The resolved literal value, when present and bound. */
  readonly value?: ArgumentValue;
  /** Whether the value came through a variable reference. */
  readonly viaVariable: boolean;
  /** The variable name, when `viaVariable` is true. */
  readonly variable?: string;
  /** Set when the argument is present but its variable has no binding. */
  readonly unboundVariable?: string;
}

/**
 * Resolve one argument name against the selection's raw arguments and the
 * bound variables. Does not validate; callers decide what a missing or
 * unbound value means.
 */
export function resolveArgument(
  argumentsBag: SelectionArguments | undefined,
  name: string,
  variables: VariableBindings,
): ResolvedArgument {
  if (argumentsBag === undefined || !Object.prototype.hasOwnProperty.call(argumentsBag, name)) {
    return { present: false, viaVariable: false };
  }
  const raw: ArgumentInput = argumentsBag[name];
  if (isVariableReference(raw)) {
    const variable = raw.$var;
    if (!hasBinding(variables, variable)) {
      return { present: true, viaVariable: true, variable, unboundVariable: variable };
    }
    return { present: true, value: variables[variable], viaVariable: true, variable };
  }
  return { present: true, value: raw, viaVariable: false };
}

/** Whether a resolved value is usable as a list length. */
export function isLengthValue(value: ArgumentValue | undefined): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** The outcome of resolving a list length. */
export type LengthResolution =
  | { readonly ok: true; readonly length: number; readonly parameter: ParameterUse }
  | { readonly ok: false; readonly rejection: AdmissionError };

function fragmentSources(sourceFragment: string | undefined): readonly string[] {
  return sourceFragment === undefined ? [] : [sourceFragment];
}

function displayValue(value: ArgumentValue | undefined): string {
  if (value === undefined) return 'no value';
  return isLiteralValue(value) ? String(value) : 'an invalid value';
}

/**
 * Resolve the requested length of a list field, enforcing the contract.
 *
 * Precedence: explicit argument (possibly via a variable), then declared
 * default. Missing and out-of-range values are rejected, never guessed.
 */
export function resolveListLength(args: {
  readonly node: SelectionNode;
  readonly describe: ListTypeDescription;
  readonly variables: VariableBindings;
  readonly path: string;
  readonly field: string;
  readonly sourceFragment?: string;
}): LengthResolution {
  const { node, describe, variables, path, field, sourceFragment } = args;
  const resolved = resolveArgument(node.arguments, describe.lengthArgument, variables);

  // An argument present with an unbound variable is a binding failure, not a
  // missing value: the caller asked for something they did not supply, and
  // silently falling back to the default would understate the cost.
  if (resolved.unboundVariable !== undefined) {
    return {
      ok: false,
      rejection: new AdmissionError({
        code: 'MISSING_LIST_LENGTH',
        message:
          `list field "${field}" needs argument "${describe.lengthArgument}", ` +
          `but its variable "${resolved.unboundVariable}" is unbound`,
        path,
        arguments: node.arguments,
        sourceFragments: fragmentSources(sourceFragment),
        parameter: {
          path,
          field,
          argument: describe.lengthArgument,
          value: null,
          variable: resolved.unboundVariable,
          source: 'argument',
          sourceFragment,
        },
      }),
    };
  }

  let length: number;
  let source: ParameterUse['source'];
  let value: ArgumentValue;
  let variable: string | undefined;

  if (resolved.present) {
    const argumentValue = resolved.value as ArgumentValue;
    if (!isLengthValue(argumentValue)) {
      return {
        ok: false,
        rejection: new AdmissionError({
          code: 'LIST_LENGTH_OUT_OF_RANGE',
          message:
            `list field "${field}" argument "${describe.lengthArgument}" must be a ` +
            `non-negative integer within [${describe.minLength}, ${describe.maxLength}], ` +
            `received ${displayValue(argumentValue)}`,
          path,
          arguments: node.arguments,
          sourceFragments: fragmentSources(sourceFragment),
          parameter: {
            path,
            field,
            argument: describe.lengthArgument,
            value: argumentValue,
            variable: resolved.variable,
            source: 'argument',
            sourceFragment,
          },
        }),
      };
    }
    length = argumentValue;
    source = 'argument';
    value = argumentValue;
    variable = resolved.variable;
  } else if (describe.defaultLength !== undefined) {
    if (!isLengthValue(describe.defaultLength)) {
      return {
        ok: false,
        rejection: new AdmissionError({
          code: 'INVALID_FIELD_DESCRIPTION',
          message:
            `list field "${field}" has a declared defaultLength that is not a ` +
            `non-negative integer: ${String(describe.defaultLength)}`,
          path,
          sourceFragments: fragmentSources(sourceFragment),
        }),
      };
    }
    length = describe.defaultLength;
    source = 'default';
    value = describe.defaultLength;
    variable = undefined;
  } else {
    return {
      ok: false,
      rejection: new AdmissionError({
        code: 'MISSING_LIST_LENGTH',
        message:
          `list field "${field}" needs argument "${describe.lengthArgument}" (or a declared ` +
          `defaultLength); neither is available, so the length cannot be bounded`,
        path,
        arguments: node.arguments,
        sourceFragments: fragmentSources(sourceFragment),
        parameter: {
          path,
          field,
          argument: describe.lengthArgument,
          value: null,
          source: 'argument',
          sourceFragment,
        },
      }),
    };
  }

  if (length < describe.minLength || length > describe.maxLength) {
    return {
      ok: false,
      rejection: new AdmissionError({
        code: 'LIST_LENGTH_OUT_OF_RANGE',
        message:
          `list field "${field}" length ${length} is outside the legal range ` +
          `[${describe.minLength}, ${describe.maxLength}]`,
        path,
        arguments: node.arguments,
        sourceFragments: fragmentSources(sourceFragment),
        parameter: {
          path,
          field,
          argument: describe.lengthArgument,
          value,
          variable,
          source,
          sourceFragment,
        },
      }),
    };
  }

  return {
    ok: true,
    length,
    parameter: {
      path,
      field,
      argument: describe.lengthArgument,
      value,
      variable,
      source,
      sourceFragment,
    },
  };
}
