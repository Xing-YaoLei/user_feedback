'use strict';

/**
 * 校验规则引擎。
 *
 * 规则在「编译后的最终配置」上求值，因此删除/覆盖后的最终状态才是校验对象；
 * 每条失败规则返回独立的 ReportError，其中：
 *   - path      ：失败涉及的最终路径（比较规则取左操作数路径，两侧在 relation 中完整保留）
 *   - locations ：真正参与本次失败关系的声明操作位置（可直接跳回编辑处）
 *   - relation  ：导致失败的具体关系（操作符、两侧取值与溯源、重复分组、缺失原因）
 * 同一条声明可被多条规则引用，每条错误各自携带自己的 relation。
 */

const { parsePath, formatPath, readPath } = require('./path');
const { normalizeLocation, formatLocation, dedupeLocations } = require('./location');
const { RuleConfigError, ERROR_CODES, createReportError } = require('./errors');
const { isDeepStrictEqual } = require('node:util');

// ---- 比较操作符 ----

function orderCompare(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a === b ? 0 : a < b ? -1 : 1;
  if (typeof a === 'string' && typeof b === 'string') return a === b ? 0 : a < b ? -1 : 1;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime() ? 0 : a.getTime() < b.getTime() ? -1 : 1;
  if (typeof a === 'number' && typeof b === 'string' && a === Number(b)) return 0;
  if (typeof b === 'number' && typeof a === 'string' && b === Number(a)) return 0;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function orderingTest(sign) {
  return (a, b) => {
    const order = orderCompare(a, b);
    const compatible =
      (typeof a === 'number' && typeof b === 'number') ||
      (typeof a === 'string' && typeof b === 'string') ||
      (a instanceof Date && b instanceof Date) ||
      (typeof a === 'number' && typeof b === 'string' && Number.isFinite(Number(b))) ||
      (typeof b === 'number' && typeof a === 'string' && Number.isFinite(Number(a)));
    if (!compatible) return { pass: false, mismatch: true };
    if (sign === 'gt') return { pass: order > 0 };
    if (sign === 'gte') return { pass: order >= 0 };
    if (sign === 'lt') return { pass: order < 0 };
    return { pass: order <= 0 };
  };
}

const OPERATORS = Object.freeze({
  eq: { symbol: '==', label: '等于', test: (a, b) => ({ pass: isDeepStrictEqual(a, b) }) },
  '=': { symbol: '==', label: '等于', test: (a, b) => ({ pass: isDeepStrictEqual(a, b) }) },
  '==': { symbol: '==', label: '等于', test: (a, b) => ({ pass: isDeepStrictEqual(a, b) }) },
  '===': { symbol: '===', label: '严格等于', test: (a, b) => ({ pass: Object.is(a, b) }) },
  equals: { symbol: '==', label: '等于', test: (a, b) => ({ pass: isDeepStrictEqual(a, b) }) },
  ne: { symbol: '!=', label: '不等于', test: (a, b) => ({ pass: !isDeepStrictEqual(a, b) }) },
  '!=': { symbol: '!=', label: '不等于', test: (a, b) => ({ pass: !isDeepStrictEqual(a, b) }) },
  '!==': { symbol: '!==', label: '严格不等于', test: (a, b) => ({ pass: !Object.is(a, b) }) },
  '<>': { symbol: '!=', label: '不等于', test: (a, b) => ({ pass: !isDeepStrictEqual(a, b) }) },
  gt: { symbol: '>', label: '大于', test: orderingTest('gt') },
  '>': { symbol: '>', label: '大于', test: orderingTest('gt') },
  greaterThan: { symbol: '>', label: '大于', test: orderingTest('gt') },
  gte: { symbol: '>=', label: '大于等于', test: orderingTest('gte') },
  '>=': { symbol: '>=', label: '大于等于', test: orderingTest('gte') },
  greaterThanOrEqual: { symbol: '>=', label: '大于等于', test: orderingTest('gte') },
  lt: { symbol: '<', label: '小于', test: orderingTest('lt') },
  '<': { symbol: '<', label: '小于', test: orderingTest('lt') },
  lessThan: { symbol: '<', label: '小于', test: orderingTest('lt') },
  lte: { symbol: '<=', label: '小于等于', test: orderingTest('lte') },
  '<=': { symbol: '<=', label: '小于等于', test: orderingTest('lte') },
  lessThanOrEqual: { symbol: '<=', label: '小于等于', test: orderingTest('lte') },
});

function normalizeOperator(input) {
  const key = String(input ?? 'eq').trim().toLowerCase();
  const operator = OPERATORS[key];
  if (!operator) {
    throw new RuleConfigError(`不支持的比较操作符 "${input}"；可选 eq/ne/gt/gte/lt/lte（或 ==、!=、>、>=、<、<=）`, {
      code: 'bad-operator',
    });
  }
  return { name: key, ...operator };
}

// ---- 规则规范化 ----

function ruleIdOf(rule, index) {
  return rule.id ?? rule.ruleId ?? rule.name ?? `rule-${index + 1}`;
}

function normalizeRules(rules) {
  if (rules == null) return [];
  const list = Array.isArray(rules) ? rules : [rules];
  return list.map((rule, index) => normalizeRule(rule, index));
}

function normalizeRule(rule, index) {
  const id = ruleIdOf(rule, index);
  if (typeof rule === 'function') {
    return { kind: 'custom', id, run: rule, message: null };
  }
  if (!rule || typeof rule !== 'object') {
    throw new RuleConfigError(`第 ${index + 1} 条规则必须是对象或函数`, { code: 'bad-rule' });
  }
  const type = String(rule.type ?? rule.kind ?? rule.ruleType ?? rule.rule ?? '').trim().toLowerCase();

  if (type.includes('compare') || type === 'comparison' || type === 'field-compare') {
    return normalizeCompareRule(rule, id);
  }
  if (type.includes('unique') || type.includes('duplicate')) {
    return normalizeUniqueRule(rule, id);
  }
  if (type.includes('required') || type === 'presence' || type === 'missing' || type === 'must-exist') {
    return normalizeRequiredRule(rule, id);
  }
  if (type === 'custom' || typeof rule.run === 'function' || typeof rule.validate === 'function') {
    const run = typeof rule.run === 'function' ? rule.run : rule.validate;
    return { kind: 'custom', id, run, message: rule.message ?? null };
  }
  throw new RuleConfigError(
    `规则 ${id} 的类型 "${rule.type ?? rule.kind ?? ''}" 无法识别；支持 compare / unique / required 或自定义函数`,
    { code: 'unknown-rule-type', ruleId: id },
  );
}

function normalizeCompareRule(rule, id) {
  const leftInput =
    rule.left ?? rule.leftPath ?? rule.leftField ?? rule.leftFieldPath ?? rule.field1 ?? rule.a ?? rule.lhs ?? rule.from ?? rule.x;
  const rightInput =
    rule.right ?? rule.rightPath ?? rule.rightField ?? rule.rightFieldPath ?? rule.field2 ?? rule.b ?? rule.rhs ?? rule.to ?? rule.y;
  if (leftInput == null || rightInput == null) {
    throw new RuleConfigError(`比较规则 ${id} 必须提供 left 与 right 两个最终字段路径`, { ruleId: id });
  }
  return {
    kind: 'compare',
    id,
    left: parsePath(leftInput),
    right: parsePath(rightInput),
    operator: normalizeOperator(rule.operator ?? rule.op ?? rule.comparison ?? rule.compare ?? rule.symbol ?? 'eq'),
    message: rule.message ?? null,
  };
}

function normalizeUniqueRule(rule, id) {
  const pathInput = rule.path ?? rule.list ?? rule.target ?? rule.collection ?? rule.itemsPath;
  if (pathInput == null) {
    throw new RuleConfigError(`唯一性规则 ${id} 必须提供列表路径 path`, { ruleId: id });
  }
  const keyInput = rule.key ?? rule.nameKey ?? rule.by ?? rule.uniqueKey ?? rule.field ?? 'name';
  const keySegments = parsePath(keyInput);
  return {
    kind: 'unique',
    id,
    path: parsePath(pathInput),
    key: keySegments,
    keyText: formatPath(keySegments),
    message: rule.message ?? null,
  };
}

function normalizeRequiredRule(rule, id) {
  const pathsInput =
    rule.paths ?? rule.fields ?? rule.required ?? rule.requiredPaths ?? rule.path ?? rule.field ?? rule.name;
  if (pathsInput == null) {
    throw new RuleConfigError(`必备字段规则 ${id} 必须提供 path（或 paths/fields）`, { ruleId: id });
  }
  const rawPaths = Array.isArray(pathsInput) ? pathsInput : [pathsInput];
  if (rawPaths.length === 0 || rawPaths.some((p) => p == null || p === '')) {
    throw new RuleConfigError(`必备字段规则 ${id} 的路径不能为空`, { ruleId: id });
  }
  return {
    kind: 'required',
    id,
    paths: rawPaths.map((p) => parsePath(p)),
    message: rule.message ?? null,
  };
}

// ---- 求值辅助 ----

function displayValue(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function operandInfo(field) {
  return {
    path: field.pathText,
    pathSegments: field.path,
    present: field.present,
    value: field.present ? field.value : undefined,
    location: field.location ?? (field.cause?.location ?? null),
    declaration: field.ref ?? field.cause?.declaration ?? null,
    absenceCause: field.cause ?? null,
  };
}

function causeDescription(cause) {
  if (!cause) return '该路径没有任何声明';
  if (cause.kind === 'delete') {
    return `被 ${cause.declaration?.layerName ? `层 "${cause.declaration.layerName}" 的 ` : ''}delete 操作移除 @ ${formatLocation(cause.location)}`;
  }
  if (cause.kind === 'element-delete') {
    return `列表元素被 delete 操作移除 @ ${formatLocation(cause.location)}`;
  }
  return '缺失';
}

// ---- 规则执行 ----

function runCompare(compiled, rule) {
  const left = compiled.getField(rule.left);
  const right = compiled.getField(rule.right);

  const relation = {
    kind: 'compare',
    operator: rule.operator.name,
    operatorSymbol: rule.operator.symbol,
    operatorLabel: rule.operator.label,
    left: operandInfo(left),
    right: operandInfo(right),
  };

  if (!left.present || !right.present) {
    const missing = [];
    const locations = [];
    if (!left.present) {
      missing.push({ side: 'left', path: left.pathText, cause: left.cause });
      if (left.cause?.location) locations.push(left.cause.location);
    } else if (left.location) {
      locations.push(left.location);
    }
    if (!right.present) {
      missing.push({ side: 'right', path: right.pathText, cause: right.cause });
      if (right.cause?.location) locations.push(right.cause.location);
    } else if (right.location) {
      locations.push(right.location);
    }
    const missingPath = missing[0]?.path ?? left.pathText;
    const message =
      rule.message ??
      `比较规则 ${rule.id} 无法求值：${missing
        .map((m) => `${m.side} 字段 ${m.path} 缺失（${causeDescription(m.cause)}）`)
        .join('；')}`;
    return [
      createReportError({
        code: ERROR_CODES.COMPARE_OPERAND_MISSING,
        ruleId: rule.id,
        ruleType: 'compare',
        message,
        path: missingPath,
        pathSegments: missing[0]?.side === 'right' ? rule.right : rule.left,
        locations: dedupeLocations(locations),
        relation: { ...relation, evaluation: 'operand-missing', missing },
      }),
    ];
  }

  const outcome = rule.operator.test(left.value, right.value);
  relation.evaluation = 'evaluated';
  relation.passed = outcome.pass;
  if (outcome.pass) return [];

  const locations = dedupeLocations([left.location, right.location]);
  const mismatch = outcome.mismatch === true;
  const message =
    rule.message ??
    `字段比较失败：${left.pathText} = ${displayValue(left.value)} ${rule.operator.symbol} ${right.pathText} = ${displayValue(
      right.value,
    )} 不成立（${rule.operator.label}）`;

  return [
    createReportError({
      code: mismatch ? ERROR_CODES.COMPARE_TYPE_MISMATCH : ERROR_CODES.COMPARE_FAILED,
      ruleId: rule.id,
      ruleType: 'compare',
      message: mismatch ? `${message}；两侧类型不可比较` : message,
      path: left.pathText,
      pathSegments: rule.left,
      locations,
      relation,
    }),
  ];
}

function groupKey(value) {
  if (value === null) return 'null:';
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') return `${type}:${String(value)}`;
  try {
    return `json:${JSON.stringify(value)}`;
  } catch {
    return `ref:${String(value)}`;
  }
}

function runUnique(compiled, rule) {
  const listing = compiled.listElements(rule.path);

  if (!listing.isList) {
    return [
      createReportError({
        code: ERROR_CODES.UNIQUE_TARGET_INVALID,
        ruleId: rule.id,
        ruleType: 'unique',
        message:
          rule.message ??
          `唯一性规则 ${rule.id} 的目标 ${listing.pathText} 不是列表（${causeDescription(listing.cause)}）`,
        path: listing.pathText,
        pathSegments: listing.path,
        locations: dedupeLocations([listing.cause?.location ?? null]),
        relation: {
          kind: 'unique-by-name',
          listPath: listing.pathText,
          key: rule.keyText,
          targetIsList: false,
          cause: listing.cause,
        },
      }),
    ];
  }

  const groups = new Map();
  for (const element of listing.elements) {
    const { found, value: keyValue } = readPath(element.value, rule.key);
    if (!found) continue; // 不具备该名称键的元素不参与「按名称唯一」
    const key = groupKey(keyValue);
    if (!groups.has(key)) groups.set(key, { keyValue, occurrences: [] });
    groups.get(key).occurrences.push(element);
  }

  const errors = [];
  for (const group of groups.values()) {
    if (group.occurrences.length < 2) continue;
    const occurrences = group.occurrences.map((element) => ({
      index: element.index,
      path: element.path,
      value: element.value,
      key: group.keyValue,
      location: element.location,
      declaration: element.declaration,
    }));
    const locations = dedupeLocations(occurrences.map((o) => o.location));
    const locationText = locations.map(formatLocation).join('、');
    errors.push(
      createReportError({
        code: ERROR_CODES.DUPLICATE_NAME,
        ruleId: rule.id,
        ruleType: 'unique',
        message:
          rule.message ??
          `列表 ${listing.pathText} 中 ${rule.keyText} = ${displayValue(group.keyValue)} 重复：当前仍存在的 ${
            group.occurrences.length
          } 个元素分别声明于 ${locationText}`,
        path: listing.pathText,
        pathSegments: listing.path,
        locations,
        relation: {
          kind: 'unique-by-name',
          listPath: listing.pathText,
          key: rule.keyText,
          duplicateKey: group.keyValue,
          occurrenceCount: group.occurrences.length,
          occurrences,
        },
      }),
    );
  }
  return errors;
}

function runRequired(compiled, rule) {
  const errors = [];
  for (const segments of rule.paths) {
    const field = compiled.getField(segments);
    if (field.present) continue;
    const cause = field.cause;
    const locations = dedupeLocations([cause?.location ?? null]);
    errors.push(
      createReportError({
        code: ERROR_CODES.REQUIRED_MISSING,
        ruleId: rule.id,
        ruleType: 'required',
        message:
          rule.message ??
          `必备字段 ${field.pathText} 缺失${
            cause ? `；使它消失的操作位于 ${formatLocation(cause.location)}` : '；所有逐层声明中都没有写入该字段'
          }`,
        path: field.pathText,
        pathSegments: field.path,
        locations,
        relation: {
          kind: 'required',
          path: field.pathText,
          present: false,
          cause,
        },
      }),
    );
  }
  return errors;
}

function runCustom(compiled, rule) {
  const context = {
    createReportError: (spec) =>
      createReportError({ ruleId: rule.id, ruleType: 'custom', ...spec }),
    ERROR_CODES,
    formatLocation,
    formatPath,
    parsePath,
    normalizeLocation,
  };
  const produced = rule.run(compiled, context);
  if (produced == null) return [];
  const list = Array.isArray(produced) ? produced : [produced];
  return list.map((item) => {
    if (!item) return null;
    if (item.severity && item.code && item.ruleId) return item; // 已是完整 ReportError
    return createReportError({ ruleId: rule.id, ruleType: 'custom', ...item });
  }).filter(Boolean);
}

/**
 * 在编译产物上执行规则。
 * @param {object} compiled compileLayers 的返回值
 * @param {Array|object|Function} rules 规则数组 / 单条规则 / 自定义函数
 * @returns {{ok:boolean, errors:Array, rules:Array}}
 */
function validateCompiled(compiled, rules) {
  if (!compiled || typeof compiled !== 'object' || typeof compiled.getField !== 'function') {
    throw new RuleConfigError('validateCompiled 的第一个参数必须是 compileLayers() 的产物', {
      code: 'bad-compiled',
    });
  }
  const normalizedRules = normalizeRules(rules);
  const errors = [];
  const ruleReports = [];

  for (const rule of normalizedRules) {
    const before = errors.length;
    let produced;
    switch (rule.kind) {
      case 'compare':
        produced = runCompare(compiled, rule);
        break;
      case 'unique':
        produced = runUnique(compiled, rule);
        break;
      case 'required':
        produced = runRequired(compiled, rule);
        break;
      case 'custom':
        produced = runCustom(compiled, rule);
        break;
      default:
        throw new RuleConfigError(`未实现的规则类型 ${rule.kind}`);
    }
    if (Array.isArray(produced)) errors.push(...produced);
    else if (produced) errors.push(produced);
    const count = errors.length - before;
    ruleReports.push({ ruleId: rule.id, ruleType: rule.kind, ok: count === 0, errorCount: count });
  }

  return { ok: errors.length === 0, errors, rules: ruleReports };
}

function splitInput(input, rulesArg) {
  if (Array.isArray(input)) {
    return { layers: input, rules: rulesArg };
  }
  if (input && typeof input === 'object' && Array.isArray(input.layers)) {
    return { layers: input.layers, rules: rulesArg ?? input.rules ?? input.checks ?? null };
  }
  throw new RuleConfigError(
    'validate / validateLayers 的第一个参数必须是逐层声明数组、{ layers, rules } 或 compileLayers 产物',
    { code: 'bad-validation-input' },
  );
}

/** 编译逐层声明并执行规则，一步得到报告（附带 compiled 便于进一步溯源）。 */
function validateLayers(input, rules) {
  const { compileLayers } = require('./compile');
  const { layers, rules: resolvedRules } = splitInput(input, rules);
  const compiled = compileLayers(layers);
  const report = validateCompiled(compiled, resolvedRules);
  return { ...report, compiled };
}

/**
 * 统一入口：
 *   validate(compiled, rules)   —— 在编译产物上校验
 *   validate(layers, rules)    —— 或直接传逐层声明（数组 / {layers,rules}）
 */
function validate(target, rules) {
  if (target && typeof target === 'object' && typeof target.getField === 'function' && target.root) {
    return validateCompiled(target, rules);
  }
  return validateLayers(target, rules);
}

module.exports = {
  validate,
  validateCompiled,
  validateLayers,
  normalizeRules,
  normalizeOperator,
  OPERATORS,
};
