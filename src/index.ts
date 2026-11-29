/**
 * CFSM 协议兼容验证模块 —— 统一入口。
 *
 * 用法见 examples/demo.ts 与 test/protocol.test.ts。
 */
export type {
  Checkpoint,
  CheckResult,
  CheckStats,
  CheckStatus,
  CompiledModel,
  CompositeState,
  Direction,
  EnabledStep,
  FrontierNode,
  Machine,
  MachineId,
  ProtocolModel,
  TraceStep,
  Transition,
  TransitionKind,
} from './types.ts';

export {
  compileModel,
  modelIdentity,
  stableStringify,
  ModelValidationError,
} from './model.ts';

export {
  applyStep,
  cloneState,
  enabledSteps,
  incomingOf,
  initialState,
  isFinal,
  outgoingOf,
  stateKey,
} from './state.ts';

export {
  assertTraceReaches,
  replayTrace,
  ResumeError,
  ReplayError,
  verifyProtocol,
} from './search.ts';
export type { VerifyOptions } from './search.ts';

export {
  decodeCheckpoint,
  encodeCheckpoint,
  loadCheckpoint,
  saveCheckpoint,
  CheckpointFormatError,
} from './checkpoint.ts';
