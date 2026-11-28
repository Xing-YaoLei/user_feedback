/** 模块对外抛出的错误基类。 */
export class DrainControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DrainControlError";
  }
}

/** 引用了当前代次中不存在的连接。 */
export class UnknownConnectionError extends DrainControlError {
  constructor(id: string) {
    super(`unknown or superseded connection: ${id}`);
    this.name = "UnknownConnectionError";
  }
}

/** 引用了当前连接中不存在的请求序号。 */
export class UnknownRequestError extends DrainControlError {
  constructor(seq: number) {
    super(`unknown request seq: ${seq}`);
    this.name = "UnknownRequestError";
  }
}

/** 在不允许排空的阶段调用了排空相关操作。 */
export class InvalidDrainStateError extends DrainControlError {
  constructor(message: string) {
    super(message);
    this.name = "InvalidDrainStateError";
  }
}
