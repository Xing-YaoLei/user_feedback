/**
 * Public module entry point.
 */

export { ActorRuntime, type RuntimeOptions } from './runtime.ts';
export { ActorCellScheduler, Turn, type Segment, type Suspension } from './scheduler.ts';
export { ContextImpl, type TurnBinding } from './context.ts';
export { InMemoryStateStore, type SaveRecord } from './adapters/memory-store.ts';
export {
  LocalTransport,
  type DeliveryInterceptor,
} from './adapters/local-transport.ts';
export {
  ActorRuntimeError,
  TurnEndedError,
  ActorBusyError,
  CancelledError,
  StaleReplyError,
  StateConflictError,
} from './errors.ts';
export type {
  ActorContext,
  ActorHandler,
  ActorId,
  ActorReply,
  ActorRequest,
  ActorTransport,
  CallId,
  ChainId,
  EventSink,
  InvocationHandle,
  PersistedState,
  RuntimeEvent,
  StateStore,
} from './types.ts';
