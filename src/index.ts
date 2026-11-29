/**
 * Public module entry point.
 */

export { ActorRuntime, type RuntimeOptions, type ReminderDeliveryOptions } from './runtime.ts';
export { ActorCellScheduler, Turn, type Segment, type Suspension } from './scheduler.ts';
export { ContextImpl, type TurnBinding, type ContextHooks } from './context.ts';
export {
  cancelReminderRow,
  applyConsumptionMarker,
  scheduleReminderRow,
  type ScheduleOutcome,
  type MarkerOutcome,
} from './reminders.ts';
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
  ReminderError,
} from './errors.ts';
export { isReminderStore } from './types.ts';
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
  ReminderCommit,
  ReminderDeliveryResult,
  ReminderDeliveryStatus,
  ReminderId,
  ReminderInvocation,
  ReminderRecord,
  ReminderScheduleInput,
  ReminderStatus,
  ReminderStore,
  ReminderTrigger,
  RuntimeEvent,
  StateStore,
} from './types.ts';
