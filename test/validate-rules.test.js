'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  compileLayers,
  validateCompiled,
  validateLayers,
  createReportError,
  RuleConfigError,
  ERROR_CODES,
  formatReport,
} = require('../src/index.js');
const { loc } = require('../fixtures/headline.js');

/** 用一组字段值快速编译并执行单条比较规则。 */
function runCompare(fields, ruleOverrides = {}, layersExtra = []) {
  const operations = Object.entries(fields).map(([path, value], i) => ({
    op: 'set',
    path,
    value,
    location: loc(`f${i}.yaml`, i + 1, 1),
  }));
  const compiled = compileLayers([{ name: 't', operations }, ...layersExtra]);
  const rule = { id: 'cmp', type: 'compare', left: 'a', right: 'b', operator: 'eq', ...ruleOverrides };
  return validateCompiled(compiled, [rule]);
}

test('compare 规则：六种操作符的通过/失败判定', () => {
  const cases = [
    { op: 'eq', a: 1, b: 1, pass: true },
    { op: 'eq', a: 1, b: 2, pass: false },
    { op: '==', a: 'x', b: 'x', pass: true },
    { op: 'ne', a: 1, b: 2, pass: true },
    { op: 'ne', a: 1, b: 1, pass: false },
    { op: '!=', a: 'a', b: 'b', pass: true },
    { op: 'gt', a: 2, b: 1, pass: true },
    { op: 'gt', a: 1, b: 1, pass: false },
    { op: '>', a: 3, b: 2, pass: true },
    { op: 'gte', a: 1, b: 1, pass: true },
    { op: 'gte', a: 0, b: 1, pass: false },
    { op: 'lt', a: 1, b: 2, pass: true },
    { op: 'lt', a: 2, b: 2, pass: false },
    { op: '<=', a: 2, b: 2, pass: true },
    { op: '<=', a: 3, b: 2, pass: false },
  ];
  for (const c of cases) {
    const report = runCompare({ a: c.a, b: c.b }, { operator: c.op });
    assert.equal(report.ok, c.pass, `operator=${c.op} a=${JSON.stringify(c.a)} b=${JSON.stringify(c.b)} 期望 pass=${c.pass}`);
    if (!c.pass) {
      assert.equal(report.errors[0].code, ERROR_CODES.COMPARE_FAILED);
      assert.equal(report.errors[0].relation.operator, c.op.toLowerCase());
    }
  }
});

test('compare 失败错误保留两侧最终值、路径与各自声明位置', () => {
  const report = runCompare({ 'db.port': 7000, 'db.max': 65535 }, {
    id: 'port-cap',
    left: 'db.port',
    right: 'db.max',
    operator: 'gt',
    message: '端口超出上限',
  });
  assert.equal(report.ok, false);
  const error = report.errors[0];
  assert.equal(error.message, '端口超出上限'); // 自定义 message 生效
  assert.equal(error.path, 'db.port'); // 主路径取左操作数
  assert.deepEqual(error.pathSegments, ['db', 'port']);
  assert.equal(error.relation.left.value, 7000);
  assert.equal(error.relation.right.value, 65535);
  assert.equal(error.relation.operatorSymbol, '>');
  assert.deepEqual(error.locations.map((l) => l.file), ['f0.yaml', 'f1.yaml']);
  assert.equal(error.locations[0].line, 1);
  assert.equal(error.locations[1].line, 2);
});

test('compare 深相等支持对象/数组；不可比较类型给出类型错误码', () => {
  const deep = runCompare({ a: { x: [1, 2] }, b: { x: [1, 2] } }, { operator: 'eq' });
  assert.equal(deep.ok, true);

  const mismatch = runCompare({ a: '8080', b: 9090 }, { operator: 'gt' });
  // 数字与数字字符串在 orderCompare 中按数值兼容，行为可预期：8080 > 9090 为 false → compare-failed
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.errors[0].code, ERROR_CODES.COMPARE_FAILED);

  const incompatible = runCompare({ a: { x: 1 }, b: 2 }, { operator: 'gt' });
  assert.equal(incompatible.errors[0].code, ERROR_CODES.COMPARE_TYPE_MISMATCH);
});

test('compare 一侧字段被删除：返回 operand-missing 且位置指向删除操作', () => {
  const setLoc = loc('base.yaml', 3);
  const delLoc = loc('edit.yaml', 9, 2);
  const compiled = compileLayers([
    {
      operations: [
        { op: 'set', path: 'a', value: 1, location: setLoc },
        { op: 'set', path: 'b', value: 2, location: loc('base.yaml', 4) },
        { op: 'delete', path: 'a', location: delLoc },
      ],
    },
  ]);
  const report = validateCompiled(compiled, [
    { id: 'cmp-missing', type: 'compare', left: 'a', right: 'b', operator: 'eq' },
  ]);
  assert.equal(report.errors.length, 1);
  const error = report.errors[0];
  assert.equal(error.code, ERROR_CODES.COMPARE_OPERAND_MISSING);
  assert.equal(error.path, 'a');
  assert.deepEqual(error.locations, [delLoc, { file: 'base.yaml', line: 4, column: 1 }]);
  assert.equal(error.relation.evaluation, 'operand-missing');
  assert.equal(error.relation.missing[0].side, 'left');
});

test('unique 规则：重复名称产生一条错误并列出全部现存元素位置', () => {
  const l1 = loc('a.yaml', 1);
  const l2 = loc('a.yaml', 2);
  const l3 = loc('b.yaml', 1);
  const compiled = compileLayers([
    {
      operations: [
        { op: 'append', path: 'svcs', value: { name: 'dup' }, location: l1 },
        { op: 'append', path: 'svcs', value: { name: 'other' }, location: loc('a.yaml', 3) },
        { op: 'append', path: 'svcs', value: { name: 'dup' }, location: l2 },
        { op: 'append', path: 'svcs', value: { name: 'dup' }, location: l3 },
      ],
    },
  ]);
  const report = validateCompiled(compiled, [{ id: 'u', type: 'unique', path: 'svcs', key: 'name' }]);
  assert.equal(report.errors.length, 1);
  const error = report.errors[0];
  assert.equal(error.code, ERROR_CODES.DUPLICATE_NAME);
  assert.equal(error.relation.duplicateKey, 'dup');
  assert.equal(error.relation.occurrenceCount, 3);
  assert.deepEqual(error.locations, [l1, l2, l3]);
  assert.deepEqual(error.relation.occurrences.map((o) => o.index), [0, 2, 3]);
});

test('unique 规则：多个重复名称按首次出现顺序产生多条错误；名称唯一时通过', () => {
  const dup = compileLayers([
    {
      operations: [
        { op: 'append', path: 'list', value: { name: 'b' }, location: loc('f', 1) },
        { op: 'append', path: 'list', value: { name: 'a' }, location: loc('f', 2) },
        { op: 'append', path: 'list', value: { name: 'b' }, location: loc('f', 3) },
        { op: 'append', path: 'list', value: { name: 'a' }, location: loc('f', 4) },
      ],
    },
  ]);
  const report = validateCompiled(dup, [{ id: 'u', type: 'unique', path: 'list', key: 'name' }]);
  assert.deepEqual(report.errors.map((e) => e.relation.duplicateKey), ['b', 'a']);

  const unique = compileLayers([
    { operations: [{ op: 'append', path: 'list', value: { name: 'a' }, location: loc('f', 1) }] },
    { operations: [{ op: 'append', path: 'list', value: { name: 'b' }, location: loc('f', 2) }] },
  ]);
  assert.equal(validateCompiled(unique, [{ type: 'unique', path: 'list', key: 'name' }]).ok, true);
});

test('unique 支持嵌套键路径，且缺少该键的元素不参与名称冲突', () => {
  const compiled = compileLayers([
    {
      operations: [
        { op: 'append', path: 'nodes', value: { meta: { id: 'n1' } }, location: loc('f', 1) },
        { op: 'append', path: 'nodes', value: { meta: { id: 'n1' } }, location: loc('f', 2) },
        { op: 'append', path: 'nodes', value: { label: 'no-id' }, location: loc('f', 3) },
      ],
    },
  ]);
  const report = validateCompiled(compiled, [{ id: 'nested', type: 'unique', path: 'nodes', key: 'meta.id' }]);
  assert.equal(report.errors.length, 1);
  assert.equal(report.errors[0].relation.key, 'meta.id');
  assert.deepEqual(report.errors[0].locations.map((l) => l.line), [1, 2]);
});

test('unique 目标列表被整体删除时返回 unique-target-invalid 并带删除位置', () => {
  const del = loc('del.yaml', 6);
  const compiled = compileLayers([
    { operations: [{ op: 'append', path: 'svcs', value: { name: 'a' }, location: loc('base', 1) }] },
    { operations: [{ op: 'delete', path: 'svcs', location: del }] },
  ]);
  const report = validateCompiled(compiled, [{ id: 'u', type: 'unique', path: 'svcs', key: 'name' }]);
  assert.equal(report.errors.length, 1);
  assert.equal(report.errors[0].code, ERROR_CODES.UNIQUE_TARGET_INVALID);
  assert.deepEqual(report.errors[0].locations, [del]);
});

test('required 规则支持 paths 批量与自定义消息；从未声明时 locations 为空', () => {
  const compiled = compileLayers([
    { operations: [{ op: 'set', path: 'present', value: 1, location: loc('f', 1) }] },
  ]);
  const report = validateCompiled(compiled, [
    { id: 'req', type: 'required', paths: ['present', 'missing.one', 'missing.two'], message: '缺少必备配置' },
  ]);
  assert.equal(report.errors.length, 2);
  assert.deepEqual(report.errors.map((e) => e.path), ['missing.one', 'missing.two']);
  for (const error of report.errors) {
    assert.equal(error.code, ERROR_CODES.REQUIRED_MISSING);
    assert.equal(error.message, '缺少必备配置');
    assert.deepEqual(error.locations, []);
    assert.equal(error.relation.cause, null);
  }
});

test('自定义函数规则可访问 compiled 与上下文，返回错误描述或完整错误', () => {
  const compiled = compileLayers([
    { operations: [{ op: 'set', path: 'count', value: 2, location: loc('f', 1) }] },
  ]);
  const rule = {
    id: 'custom-count',
    type: 'custom',
    run(compiledValue, ctx) {
      const field = compiledValue.getField('count');
      if (field.value < 3) {
        return ctx.createReportError({
          code: 'custom-count-low',
          message: 'count 必须至少为 3',
          path: 'count',
          locations: [field.location],
          relation: { kind: 'custom', count: field.value },
        });
      }
      return null;
    },
  };
  const report = validateCompiled(compiled, [rule]);
  assert.equal(report.errors.length, 1);
  assert.equal(report.errors[0].code, 'custom-count-low');
  assert.equal(report.errors[0].ruleId, 'custom-count');
  assert.deepEqual(report.errors[0].locations, [loc('f', 1, 1)]);
});

test('规则配置错误（缺路径/未知类型/坏操作符）抛出 RuleConfigError', () => {
  const compiled = compileLayers([]);
  assert.throws(() => validateCompiled(compiled, [{ type: 'compare', left: 'a' }]), RuleConfigError);
  assert.throws(() => validateCompiled(compiled, [{ type: 'unique' }]), RuleConfigError);
  assert.throws(() => validateCompiled(compiled, [{ type: 'required' }]), RuleConfigError);
  assert.throws(() => validateCompiled(compiled, [{ type: 'nonsense' }]), RuleConfigError);
  assert.throws(
    () => validateCompiled(compiled, [{ type: 'compare', left: 'a', right: 'b', operator: '≈' }]),
    RuleConfigError,
  );
});

test('formatReport 输出包含路径与跳转位置的中文文本', () => {
  const scenario = require('../fixtures/headline.js').createRequiredDeleteScenario();
  const report = validateLayers(scenario.layers, scenario.rules);
  const text = formatReport(report);
  assert.ok(text.includes('校验未通过：共 1 个错误'));
  assert.ok(text.includes('database.port'));
  assert.ok(text.includes('overlays/remove-port.yaml:15:3'));

  const okReport = validateLayers(
    [{ operations: [{ op: 'set', path: 'a', value: 1, location: loc('f', 1) }] }],
    [{ type: 'required', path: 'a' }],
  );
  assert.ok(formatReport(okReport).includes('校验通过'));
});

test('createReportError 生成 JSON 安全的完整错误结构', () => {
  const error = createReportError({
    code: 'x',
    ruleId: 'r',
    ruleType: 'compare',
    message: 'm',
    path: 'a.b',
    locations: [loc('f', 1)],
    relation: { k: 1 },
  });
  const json = JSON.parse(JSON.stringify(error));
  assert.equal(json.primaryLocation.line, 1);
  assert.equal(json.relation.k, 1);
  assert.equal(json.severity, 'error');
});
