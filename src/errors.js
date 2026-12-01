/**
 * 组合发现接口的统一错误类型。
 *
 * 域内“找不到可用组合”不是异常，而是 `resolveCombination` 返回的
 * `{ ok: false, status: 'blocked' }` 结果；只有输入结构/目录数据
 * 不合法、文件或 HTTP 层失败时才抛出 {@link DiscoveryError}。
 */
export class DiscoveryError extends Error {
  /**
   * @param {string} code 机器可读错误码
   * @param {string} message 中文错误信息
   * @param {Record<string, unknown>} [details] 附加诊断信息
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DiscoveryError';
    this.code = code;
    this.details = details;
  }
}

export const ErrorCodes = Object.freeze({
  CATALOG_INVALID: 'CATALOG_INVALID',
  REQUEST_INVALID: 'REQUEST_INVALID',
  FILE_NOT_FOUND: 'FILE_NOT_FOUND',
  JSON_PARSE_FAILED: 'JSON_PARSE_FAILED',
  CATALOG_VERSION_NOT_FOUND: 'CATALOG_VERSION_NOT_FOUND',
  HTTP_BAD_REQUEST: 'HTTP_BAD_REQUEST',
  HTTP_INTERNAL: 'HTTP_INTERNAL',
  CLIENT_HTTP_ERROR: 'CLIENT_HTTP_ERROR',
});
