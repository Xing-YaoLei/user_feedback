'use strict';

/**
 * pro239-config-provenance —— 逐层配置编译与带溯源的校验模块（CODE-239）。
 *
 * 快速上手：
 *
 *   const { validateLayers } = require('./src/index.js');
 *
 *   const report = validateLayers(
 *     [
 *       { name: 'base', source: 'config/base.yaml', operations: [ ... ] },
 *       { name: 'overlay', source: 'config/overlay.yaml', operations: [ ... ] },
 *     ],
 *     [
 *       { id: 'port-order', type: 'compare', left: 'db.port', right: 'db.minPort', operator: 'gte' },
 *       { id: 'services-name-unique', type: 'unique', path: 'services', key: 'name' },
 *       { id: 'db-port-required', type: 'required', path: 'db.port' },
 *     ],
 *   );
 *
 *   if (!report.ok) console.log(report.errors); // 每条错误含 path / locations / relation
 *
 * 详见 README.md 与 examples/demo.js。
 */

const { compileLayers } = require('./compile');
const { validate, validateCompiled, validateLayers, normalizeRules } = require('./validate');
const {
  jumpTargets,
  formatError,
  formatReport,
  createEditorLocator,
} = require('./report');
const { normalizeLocation, formatLocation, parseLocationString, sameLocation, dedupeLocations } = require('./location');
const { parsePath, formatPath, readPath, isPlainObject } = require('./path');
const { CompileError, RuleConfigError, Pro239Error, ERROR_CODES, createReportError } = require('./errors');

module.exports = {
  // 编译
  compileLayers,
  compile: compileLayers,
  // 校验
  validate,
  validateCompiled,
  validateLayers,
  normalizeRules,
  // 报告 / 编辑页跳转适配器
  jumpTargets,
  formatError,
  formatReport,
  createEditorLocator,
  // 工具
  normalizeLocation,
  parseLocationString,
  formatLocation,
  sameLocation,
  dedupeLocations,
  parsePath,
  formatPath,
  readPath,
  isPlainObject,
  // 错误类型与常量
  Pro239Error,
  CompileError,
  RuleConfigError,
  ERROR_CODES,
  createReportError,
};
