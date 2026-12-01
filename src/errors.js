/**
 * 统一的组装错误类型与错误码。
 *
 * 所有可预期的组装失败都抛出 AssemblyError，其 `details` 是结构化诊断，
 * 包含题面要求的“涉及的导入别名”与“定义位置”。
 */

export const CODES = Object.freeze({
  INVALID_COMPONENT: 'INVALID_COMPONENT',
  INVALID_REFERENCE: 'INVALID_REFERENCE',
  COMPONENT_NOT_FOUND: 'COMPONENT_NOT_FOUND',
  ITEM_NOT_FOUND: 'ITEM_NOT_FOUND',
  ITEM_NOT_PUBLIC: 'ITEM_NOT_PUBLIC',
  PATH_NOT_FOUND: 'REFERENCE_PATH_NOT_FOUND',
  CYCLE_DETECTED: 'CYCLE_DETECTED',
  ASSEMBLY_FAILED: 'ASSEMBLY_FAILED',
});

export class AssemblyError extends Error {
  /**
   * @param {string} code 取自 CODES
   * @param {string} message 面向人的中文说明
   * @param {Record<string, unknown>} [details] 结构化诊断
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AssemblyError';
    this.code = code;
    /** @type {Record<string, unknown>} */
    this.details = details;
    if (typeof Error.captureStackTrace === 'function') {
      Error.captureStackTrace(this, AssemblyError);
    }
  }

  /** 可直接 JSON 序列化的诊断对象（CLI / 安全入口使用）。 */
  toJSON() {
    return { name: this.name, code: this.code, message: this.message, details: this.details };
  }
}

export function isAssemblyError(value) {
  return value instanceof AssemblyError;
}
