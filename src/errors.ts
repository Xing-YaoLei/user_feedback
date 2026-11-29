/** 快照已过期：明确终止，不自动更换新快照。 */
export class SnapshotExpiredError extends Error {
  constructor(message = 'snapshot expired') {
    super(message);
    this.name = 'SnapshotExpiredError';
  }
}

/** 快照不一致：重读时已递交前缀或下一游标发生变化，拒绝继续拼接。 */
export class SnapshotInconsistencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotInconsistencyError';
  }
}

/** 失败页在重试预算内仍无法恢复。 */
export class RetryExhaustedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryExhaustedError';
  }
}

/** 协议违规（如单记录超过调用方设定的最大字节数、配置非法）。 */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

/** 流被取消（关闭路径上的正常信号，非故障）。 */
export class StreamCancelledError extends Error {
  constructor(message = 'stream cancelled') {
    super(message);
    this.name = 'StreamCancelledError';
  }
}
