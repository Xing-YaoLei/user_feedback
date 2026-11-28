import type { TargetAcceptInput, TargetAcceptResult, TargetAdapter } from '../types.ts';

export interface AcceptedDelivery {
  derivationId: string;
  operationId: string;
  branchId: string;
  sourceBranchId: string;
  sourceQueue: string;
  targetQueue: string;
  metadataPath: string[];
  receipt: string;
  acceptedAt: string;
  /** Number of times the adapter was asked to accept this derivationId. */
  attempts: number;
}

export interface InMemoryAdapterOptions {
  /** Fail the first N accept calls (after recording the attempt). */
  failFirst?: number;
  /** Throw on a specific derivationId, simulating an unreachable target. */
  throwFor?: (input: TargetAcceptInput) => boolean;
  /** Return accepted:false for a specific derivationId. */
  rejectFor?: (input: TargetAcceptInput) => boolean;
  clock?: () => string;
}

/**
 * A caller-side target adapter used for local verification. It treats
 * derivationId as its idempotency key: accepting the same derivationId twice
 * returns the original receipt and never creates a second delivery.
 */
export class InMemoryTargetAdapter implements TargetAdapter {
  readonly deliveries = new Map<string, AcceptedDelivery>();
  private readonly callLog: Array<{ derivationId: string; operationId: string; at: string }> = [];
  private readonly options: InMemoryAdapterOptions;
  private failRemaining: number;

  constructor(options: InMemoryAdapterOptions = {}) {
    this.options = options;
    this.failRemaining = options.failFirst ?? 0;
  }

  get calls(): ReadonlyArray<{ derivationId: string; operationId: string; at: string }> {
    return this.callLog;
  }

  acceptCountFor(derivationId: string): number {
    return this.callLog.filter((c) => c.derivationId === derivationId).length;
  }

  async accept(input: TargetAcceptInput): Promise<TargetAcceptResult> {
    const at = this.options.clock ? this.options.clock() : new Date().toISOString();
    this.callLog.push({ derivationId: input.derivationId, operationId: input.operationId, at });

    if (this.options.throwFor?.(input)) {
      throw new Error(`target adapter cannot reach ${input.targetQueue}`);
    }
    if (this.failRemaining > 0) {
      this.failRemaining -= 1;
      throw new Error('transient target failure');
    }
    if (this.options.rejectFor?.(input)) {
      return { accepted: false };
    }

    const existing = this.deliveries.get(input.derivationId);
    if (existing) {
      existing.attempts += 1;
      // Same derivationId: return the original receipt, no duplicate delivery.
      return { accepted: true, receipt: existing.receipt };
    }

    const receipt = `rcpt-${input.derivationId}-${input.targetQueue}`;
    this.deliveries.set(input.derivationId, {
      derivationId: input.derivationId,
      operationId: input.operationId,
      branchId: input.branchId,
      sourceBranchId: input.sourceBranchId,
      sourceQueue: input.sourceQueue,
      targetQueue: input.targetQueue,
      metadataPath: [...input.metadata.path],
      receipt,
      acceptedAt: at,
      attempts: 1,
    });
    return { accepted: true, receipt };
  }
}
