import { digestPayload } from './digest.ts';
import type { Payload, ViewId } from './protocol.ts';

export class AllocationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AllocationError';
  }
}

/**
 * One allocator per view. Sequence numbers start at 1, increase monotonically,
 * and bind one payload fingerprint for the lifetime of the view.
 *
 * The trusted management adapter owns these; survivors never allocate.
 */
export class ViewSequenceAllocator {
  readonly view: ViewId;
  private nextSeq = 1;
  private readonly bindings = new Map<number, string>();
  private isFrozen = false;

  constructor(view: ViewId) {
    if (typeof view !== 'string' || view.length === 0) {
      throw new AllocationError('view name must be a non-empty string');
    }
    this.view = view;
  }

  get frozen(): boolean {
    return this.isFrozen;
  }

  /** Highest sequence number handed out (0 when nothing was allocated). */
  get highWater(): number {
    return this.nextSeq - 1;
  }

  allocate(payload: Payload): { seq: number; digest: string } {
    if (this.isFrozen) {
      throw new AllocationError(
        `view "${this.view}" is frozen: no new sequence numbers can be allocated`,
      );
    }
    const digest = digestPayload(payload);
    const seq = this.nextSeq;
    this.nextSeq += 1;
    this.bindings.set(seq, digest);
    return { seq, digest };
  }

  /**
   * Bind a sequence number allocated outside this process (replay/recovery).
   * Rebinding the same number to a different payload is fatal.
   */
  bind(seq: number, digest: string): void {
    if (this.isFrozen) {
      throw new AllocationError(
        `view "${this.view}" is frozen: cannot bind new sequence numbers`,
      );
    }
    if (!Number.isInteger(seq) || seq < 1) {
      throw new AllocationError(
        `sequence number must be a positive integer, received ${String(seq)}`,
      );
    }
    const existing = this.bindings.get(seq);
    if (existing !== undefined && existing !== digest) {
      throw new AllocationError(
        `sequence ${seq} in view "${this.view}" is already bound to a different payload`,
      );
    }
    this.bindings.set(seq, digest);
    if (seq >= this.nextSeq) {
      this.nextSeq = seq + 1;
    }
  }

  bindingFor(seq: number): string | undefined {
    return this.bindings.get(seq);
  }

  /** True when the digest matches the binding, or nothing is bound yet. */
  verify(seq: number, digest: string): boolean {
    const bound = this.bindings.get(seq);
    return bound === undefined || bound === digest;
  }

  freeze(): void {
    this.isFrozen = true;
  }

  snapshot(): ReadonlyMap<number, string> {
    return new Map(this.bindings);
  }
}
