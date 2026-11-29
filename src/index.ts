import { DrainCoordinator } from "./coordinator.ts";
import { defaultScheduler } from "./scheduler.ts";

export { DrainCoordinator } from "./coordinator.ts";
export { defaultScheduler } from "./scheduler.ts";
export {
  DrainControlError,
  InvalidDrainStateError,
  UnknownConnectionError,
  UnknownRequestError,
} from "./errors.ts";
export type {
  AcceptConnectionResult,
  AcceptRequestResult,
  AcceptedConnection,
  AcceptedRequest,
  Chunk,
  ConnectionId,
  ConnectionInfo,
  ConnectionStatus,
  CoordinatorOptions,
  DrainStatus,
  ExecutionAdapter,
  GoAwayNotice,
  GroupDrainResult,
  RejectedConnection,
  RejectedRequest,
  RequestContext,
  RequestHandler,
  RequestId,
  RequestInfo,
  RequestStatus,
  Scheduler,
  TerminalKind,
  TransportAdapter,
} from "./types.ts";
export { deferred } from "./internal.ts";

import type { ExecutionAdapter, RequestContext, RequestHandler } from "./types.ts";

/**
 * 最简执行适配器：直接调用 handler。
 * 真实环境可在此注入线程池、资源限额等。
 */
export class DirectExecutionAdapter implements ExecutionAdapter {
  run(handler: RequestHandler, ctx: RequestContext): Promise<void> {
    return handler(ctx);
  }
}

/** 便捷构造：使用直接执行适配器的协调器。 */
export function createCoordinator(
  transport: ConstructorParameters<typeof DrainCoordinator>[0]["transport"],
  options: Omit<ConstructorParameters<typeof DrainCoordinator>[0], "transport" | "execution"> = {},
): DrainCoordinator {
  return new DrainCoordinator({
    transport,
    execution: new DirectExecutionAdapter(),
    ...options,
  });
}
