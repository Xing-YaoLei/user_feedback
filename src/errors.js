/**
 * 领域错误类型。所有错误都携带结构化细节，便于程序判断与测试断言；
 * message 本身已是可直接展示给值班员的中文说明（含具体链路）。
 */
import { formatProblemLine } from './format.js';

export class ConfigPackageError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ConfigPackageError';
    Object.assign(this, details);
  }
}

/** 输入参数/数据不合法 */
export class ValidationError extends ConfigPackageError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'ValidationError';
  }
}

/** 应用、发布、片段等不存在 */
export class NotFoundError extends ConfigPackageError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'NotFoundError';
  }
}

/**
 * 发布期引用链解析失败：引用环、目标片段缺失/已回收、层级过深等。
 * problems 中每一项都带具体链路 chain。
 */
export class ChainProblemError extends ConfigPackageError {
  constructor(problems) {
    const list = (problems || []).map(formatProblemLine).join('\n');
    super(`引用链校验未通过（${(problems || []).length} 个问题），本次发布已中止且不改变当前发布：\n${list}`, {
      problems,
    });
    this.name = 'ChainProblemError';
  }
}

/**
 * 回退被阻止：目标发布的钉定链路存在引用环，或钉定的片段版本已过保留期被回收/缺失/哈希不符。
 * 调用方必须跳过回退，应用当前发布保持不变。
 */
export class RollbackBlockedError extends ConfigPackageError {
  constructor({ appId, releaseId, blockers, currentReleaseId }) {
    const list = (blockers || []).map(formatProblemLine).join('\n');
    super(
      `回退应用「${appId}」到发布「${releaseId}」被阻止：已跳过回退，当前发布仍为「${currentReleaseId ?? '(无)'}」。\n${list}`,
      { appId, releaseId, blockers, currentReleaseId },
    );
    this.name = 'RollbackBlockedError';
  }
}
