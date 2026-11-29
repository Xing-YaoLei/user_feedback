/**
 * Deterministic in-process transport used by tests and the demo.
 *
 * Messages are queued in send order and delivered in FIFO order. Messages are
 * deep-frozen copies, so a receiver can never mutate another node's state by
 * accident. The queue is the only source of interleaving in the simulation,
 * which keeps crash/reorder/drop scenarios reproducible.
 */

export type Receiver = (from: string, message: unknown) => void;

export interface Transport {
  register(node: string, receiver: Receiver): void;
  unregister(node: string): void;
  has(node: string): boolean;
  send(from: string, to: string, message: unknown): void;
  /** True when no queued delivery remains. */
  idle(): boolean;
  /** Number of queued (not yet delivered) messages. */
  pending(): number;
  /** Deliver exactly one queued message; false when empty. */
  step(): boolean;
  /** Deliver until the queue is empty or the safety limit is reached. */
  drain(limit?: number): void;
  /** Drop every queued delivery (simulates a transport partition/crash). */
  dropAll(): void;
}

interface Envelope {
  from: string;
  to: string;
  message: unknown;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

export function cloneForWire<T>(value: T): T {
  return deepFreeze(JSON.parse(JSON.stringify(value)) as T);
}

export type Interceptor = (
  from: string,
  to: string,
  message: unknown,
) => boolean;

export class InMemoryTransport implements Transport {
  private queue: Envelope[] = [];
  private readonly receivers = new Map<string, Receiver>();
  /** Predicates that may drop a message by returning false. */
  private readonly interceptors: Interceptor[] = [];

  register(node: string, receiver: Receiver): void {
    if (this.receivers.has(node)) {
      throw new Error(`transport already has a receiver for "${node}"`);
    }
    this.receivers.set(node, receiver);
  }

  unregister(node: string): void {
    this.receivers.delete(node);
  }

  has(node: string): boolean {
    return this.receivers.has(node);
  }

  intercept(predicate: Interceptor): void {
    this.interceptors.push(predicate);
  }

  send(from: string, to: string, message: unknown): void {
    if (!this.receivers.has(to)) return; // unknown recipient: silently dropped
    for (const interceptor of this.interceptors) {
      if (!interceptor(from, to, message)) return;
    }
    this.queue.push({ from, to, message: cloneForWire(message) });
  }

  idle(): boolean {
    return this.queue.length === 0;
  }

  pending(): number {
    return this.queue.length;
  }

  dropAll(): void {
    this.queue = [];
  }

  step(): boolean {
    const envelope = this.queue.shift();
    if (envelope === undefined) return false;
    const receiver = this.receivers.get(envelope.to);
    if (receiver !== undefined) receiver(envelope.from, envelope.message);
    return true;
  }

  drain(limit = 100_000): void {
    let delivered = 0;
    while (this.queue.length > 0) {
      if (delivered >= limit) {
        throw new Error(
          `transport did not quiesce within ${limit} deliveries; possible message loop`,
        );
      }
      this.step();
      delivered += 1;
    }
  }
}
