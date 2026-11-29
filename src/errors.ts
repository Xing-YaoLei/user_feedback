/** 编解码失败的错误码。 */
export type ErrorCode =
  | "INVALID_PARAMETERS"
  | "BUDGET_EXCEEDED"
  | "PARAM_CONFLICT"
  | "MALFORMED_MANIFEST"
  | "INSUFFICIENT_SHARDS"
  | "DIGEST_MISMATCH"
  | "MALFORMED_BATCH";

/** 带机器可读错误码的编解码异常。 */
export class CodecError extends Error {
  readonly code: ErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "CodecError";
    this.code = code;
    this.details = details;
  }
}
