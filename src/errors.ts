/**
 * Error type used by every validation path in the module.
 *
 * `code` is stable and machine-readable so callers can branch on it without
 * parsing messages. Nothing throws for ordinary rejection paths on the
 * estimator (those are returned as result objects with the original state
 * intact); thrown errors are reserved for malformed construction input and
 * misuse of the API.
 */
export class ClockModelError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ClockModelError";
    this.code = code;
    this.details = details;
  }
}
