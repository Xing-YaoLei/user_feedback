'use strict';

/**
 * 模块内的错误类型与校验错误构造。
 *
 * 校验失败（规则不通过）不抛异常，而是收集为普通 JSON 安全的 ReportError，
 * 因为配置编辑页需要批量拿到「最终路径 + 可跳转声明位置」。
 * 输入/编译层面的硬错误（路径冲突、未知操作等）抛 CompileError / RuleConfigError。
 */

class Pro239Error extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'Pro239Error';
    if (details) Object.assign(this, details);
  }
}

/** 输入声明无法编译（例如向标量路径追加列表）。 */
class CompileError extends Pro239Error {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'CompileError';
    this.code = details.code || 'compile-error';
  }
}

/** 校验规则定义本身非法（缺字段、未知类型等）。 */
class RuleConfigError extends Pro239Error {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'RuleConfigError';
    this.code = details.code || 'rule-config-error';
  }
}

const ERROR_CODES = Object.freeze({
  COMPARE_FAILED: 'compare-failed',
  COMPARE_OPERAND_MISSING: 'compare-operand-missing',
  COMPARE_TYPE_MISMATCH: 'compare-type-mismatch',
  DUPLICATE_NAME: 'duplicate-list-name',
  UNIQUE_TARGET_INVALID: 'unique-target-invalid',
  REQUIRED_MISSING: 'required-field-missing',
  CUSTOM_FAILED: 'custom-rule-failed',
});

/**
 * 构造一条校验报告错误（普通对象，可直接 JSON.stringify）。
 *
 * @param {object} spec
 * @param {string} spec.code
 * @param {string} spec.ruleId
 * @param {string} spec.ruleType
 * @param {string} spec.message
 * @param {string} [spec.path]            最终路径（渲染后的字符串）
 * @param {string[]} [spec.pathSegments]
 * @param {Array} [spec.locations]       真正参与、可跳转的声明位置
 * @param {object} [spec.relation]       导致失败的关系（逐规则保留）
 * @returns {ReportError}
 */
function createReportError(spec) {
  const locations = Array.isArray(spec.locations) ? spec.locations : [];
  return {
    severity: 'error',
    code: spec.code,
    ruleId: spec.ruleId,
    ruleType: spec.ruleType,
    message: spec.message,
    path: spec.path ?? null,
    pathSegments: Array.isArray(spec.pathSegments) ? spec.pathSegments.map(String) : [],
    locations,
    primaryLocation: locations.length > 0 ? locations[0] : null,
    relation: spec.relation ?? null,
  };
}

module.exports = {
  Pro239Error,
  CompileError,
  RuleConfigError,
  ERROR_CODES,
  createReportError,
};
