/**
 * Typed failures. Input errors are never swallowed: they are reported to the
 * caller as thrown errors carrying a stable `code` and structured `details`,
 * and no payload bytes are dropped silently.
 */

export type InputErrorCode =
  | "UNKNOWN_PUBLISHER"
  | "GENERATION_MISMATCH"
  | "INVALID_SEQUENCE"
  | "INVALID_SELF_DEPENDENCY"
  | "INVALID_VECTOR"
  | "DUPLICATE_CONFLICT"
  | "PROOF_CONFLICT"
  | "INVALID_PROOF"
  | "UNKNOWN_REVISION"
  | "REVISION_EXISTS";

export class InputError extends Error {
  readonly code: InputErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: InputErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(`${code}: ${message}`);
    this.name = "InputError";
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}
