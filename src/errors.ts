export type RouterErrorCode =
  | "invalid-config"
  | "invalid-endpoint-id"
  | "invalid-weight"
  | "weight-overflow"
  | "invalid-generation"
  | "invalid-baseline"
  | "duplicate-endpoint"
  | "endpoint-not-found"
  | "no-endpoints"
  | "invalid-time"
  | "invalid-latency"
  | "invalid-completed-at"
  | "invalid-outcome"
  | "invalid-random-draw"
  | "invalid-token"
  | "unknown-attempt"
  | "internal-invariant";

/**
 * Every deliberate validation failure in this package throws this error, so
 * callers can branch on a stable `code` instead of parsing messages.
 */
export class RouterError extends Error {
  readonly code: RouterErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: RouterErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "RouterError";
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

export function isRouterError(value: unknown): value is RouterError {
  return value instanceof RouterError;
}
