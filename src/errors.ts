export class KernelError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "KernelError";
    this.code = code;
  }
}

export class DuplicateMessageError extends KernelError {
  readonly messageId: string;

  constructor(messageId: string) {
    super("duplicate-message", `message id already registered: ${messageId}`);
    this.name = "DuplicateMessageError";
    this.messageId = messageId;
  }
}

export class InvalidMessageError extends KernelError {
  constructor(message: string) {
    super("invalid-message", message);
    this.name = "InvalidMessageError";
  }
}

export class InvalidRuleError extends KernelError {
  constructor(message: string) {
    super("invalid-rule", message);
    this.name = "InvalidRuleError";
  }
}

export type LimitKind = "messages" | "compositions";

export class LimitExceededError extends KernelError {
  readonly limit: LimitKind;
  readonly usage: number;
  readonly attempted: number;
  readonly allowed: number;

  constructor(limit: LimitKind, usage: number, attempted: number, allowed: number) {
    super(
      "limit-exceeded",
      `${limit} limit exceeded: usage ${usage} + ${attempted} > ${allowed}`,
    );
    this.name = "LimitExceededError";
    this.limit = limit;
    this.usage = usage;
    this.attempted = attempted;
    this.allowed = allowed;
  }
}

export class InvariantError extends KernelError {
  constructor(message: string) {
    super("invariant", message);
    this.name = "InvariantError";
  }
}
