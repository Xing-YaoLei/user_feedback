/**
 * Local loopback transport: every outbound request is handed straight back to
 * the runtime's receive() entry point. This stands in for a real network
 * transport while preserving the exact envelope contract (request/reply with
 * chain id, call id, generation and state version).
 *
 * An optional interceptor allows tests to delay, reorder or swallow
 * deliveries to simulate late replies and reactivation races.
 */

import type {
  ActorReply,
  ActorRequest,
  ActorTransport,
} from '../types.ts';

export type DeliveryInterceptor = (
  request: ActorRequest,
  next: (req: ActorRequest) => Promise<ActorReply>,
) => Promise<ActorReply>;

export class LocalTransport implements ActorTransport {
  readonly delivered: ActorRequest[] = [];
  private readonly receiver: (req: ActorRequest) => Promise<ActorReply>;
  private readonly interceptor?: DeliveryInterceptor;

  constructor(
    receiver: (req: ActorRequest) => Promise<ActorReply>,
    interceptor?: DeliveryInterceptor,
  ) {
    this.receiver = receiver;
    this.interceptor = interceptor;
  }

  async deliver(request: ActorRequest): Promise<ActorReply> {
    this.delivered.push(request);
    const next = (req: ActorRequest): Promise<ActorReply> => this.receiver(req);
    return this.interceptor
      ? await this.interceptor(request, next)
      : await next(request);
  }
}
