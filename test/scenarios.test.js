'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  validateLayers,
  validate,
  compileLayers,
  createEditorLocator,
  jumpTargets,
  sameLocation,
  ERROR_CODES,
} = require('../src/index.js');
const {
  createUniqueReaddScenario,
  createRequiredDeleteScenario,
  createSharedDeclarationScenario,
  createHealthyScenario,
  loc,
} = require('../fixtures/headline.js');

test('题面情形一：旧元素被上层删除后又重加，重复冲突只指向当前仍存在的两项', () => {
  const scenario = createUniqueReaddScenario();
  const report = validateLayers(scenario.layers, scenario.rules);

  assert.equal(report.ok, false, '应当检出重复');
  assert.equal(report.errors.length, 1, '同名分组只产生一条错误');

  const error = report.errors[0];
  assert.equal(error.code, ERROR_CODES.DUPLICATE_NAME);
  assert.equal(error.ruleId, 'services-name-unique');
  assert.equal(error.ruleType, 'unique');
  assert.equal(error.path, 'services');
  assert.deepEqual(error.pathSegments, ['services']);

  // 核心断言：locations 恰好是当前仍存在的两项声明位置，顺序按最终列表顺序
  assert.deepEqual(error.locations, scenario.expected.liveLocations);
  assert.equal(error.primaryLocation, error.locations[0]);

  // 已删除的旧元素位置、以及删除操作本身的位置，都不得出现在冲突跳转目标中
  for (const location of error.locations) {
    assert.ok(
      !sameLocation(location, scenario.expected.deletedOldLocation),
      '已删除的旧元素声明不应成为重复冲突目标',
    );
    assert.ok(
      !sameLocation(location, scenario.expected.deleteOperationLocation),
      '删除操作不是当前重复冲突的参与声明',
    );
  }

  // relation 完整保留导致失败的关系：重复键、最终下标、最终路径、各元素声明
  const relation = error.relation;
  assert.equal(relation.kind, 'unique-by-name');
  assert.equal(relation.listPath, 'services');
  assert.equal(relation.key, 'name');
  assert.equal(relation.duplicateKey, 'dup');
  assert.equal(relation.occurrenceCount, 2);
  assert.deepEqual(
    relation.occurrences.map((o) => o.path),
    scenario.expected.survivingFinalPaths,
  );
  assert.deepEqual(relation.occurrences.map((o) => o.index), [1, 2]);
  assert.deepEqual(relation.occurrences.map((o) => o.location), scenario.expected.liveLocations);
  assert.equal(relation.occurrences[0].value.tag, 'keep');
  assert.equal(relation.occurrences[1].value.tag, 'readded');
  assert.equal(relation.occurrences[0].declaration.op, 'append');
  assert.equal(relation.occurrences[1].declaration.layerName, 'readd-dup');

  // 编译后的最终配置里，旧元素确实已经消失，重加元素存在
  assert.deepEqual(report.compiled.value.services, scenario.expected.finalServices);
  const listing = report.compiled.listElements('services');
  assert.equal(listing.elements.length, 3);
  assert.equal(listing.deadCount, 1, '被选择器删除的旧元素保留为死亡记录但不进入最终值');

  // 编辑页适配器：默认打开主位置（第一项），all=true 打开两项
  const recorder = createEditorLocator();
  const primaryJumps = recorder.openError(error);
  assert.equal(primaryJumps.length, 1);
  assert.deepEqual(primaryJumps[0].location, scenario.expected.liveLocations[0]);
  assert.equal(primaryJumps[0].target, 'config/base/services.yaml:14:3');

  const allJumps = createEditorLocator().openError(error, { all: true });
  assert.deepEqual(
    allJumps.map((j) => j.target),
    ['config/base/services.yaml:14:3', 'overlays/readd.yaml:9:3'],
  );
  assert.deepEqual(jumpTargets(error).map((t) => t.file), [
    'config/base/services.yaml',
    'overlays/readd.yaml',
  ]);
});

test('题面情形二：必备字段被删除，错误位置回到使它消失的删除操作', () => {
  const scenario = createRequiredDeleteScenario();
  const report = validateLayers(scenario.layers, scenario.rules);

  assert.equal(report.ok, false);
  assert.equal(report.errors.length, 1);
  const error = report.errors[0];

  assert.equal(error.code, ERROR_CODES.REQUIRED_MISSING);
  assert.equal(error.ruleId, 'database-port-required');
  assert.equal(error.path, 'database.port');

  // 核心断言：跳转位置是 delete 操作，而不是最初的 set 声明
  assert.deepEqual(error.locations, [scenario.expected.deleteLocation]);
  assert.notDeepEqual(error.locations[0], scenario.expected.originalSetLocation);
  assert.deepEqual(error.primaryLocation, scenario.expected.deleteLocation);

  const cause = error.relation.cause;
  assert.ok(cause, 'relation 必须携带缺失原因');
  assert.equal(cause.kind, 'delete');
  assert.equal(cause.deletedPath, 'database.port');
  assert.deepEqual(cause.location, scenario.expected.deleteLocation);
  assert.equal(cause.declaration.op, 'delete');
  assert.equal(cause.declaration.layerName, 'remove-port');
  assert.equal(cause.declaration.location.line, 15);

  // 最终值中 port 消失，同层未被删除的 host 仍在
  assert.deepEqual(report.compiled.value.database, scenario.expected.finalDatabase);
  assert.equal(report.compiled.getField('database.host').present, true);
  assert.equal(report.compiled.getField('database.host').location.file, 'config/base/app.yaml');

  const jumps = createEditorLocator().openError(error, { all: true });
  assert.equal(jumps[0].target, 'overlays/remove-port.yaml:15:3');
});

test('情形二扩展：祖先字段被整体删除时，必备子字段定位到祖先删除操作', () => {
  const setLoc = loc('config/base/app.yaml', 12, 5);
  const ancestorDeleteLoc = loc('overlays/wipe-db.yaml', 4, 1);
  const layers = [
    {
      name: 'base',
      operations: [
        { op: 'set', path: ['database', 'port'], value: 5432, location: setLoc },
        { op: 'set', path: ['database', 'host'], value: 'h', location: loc('base.yaml', 10) },
      ],
    },
    {
      name: 'wipe-db',
      operations: [{ op: 'delete', path: ['database'], location: ancestorDeleteLoc }],
    },
  ];
  const report = validateLayers(layers, [{ id: 'port-req', type: 'required', path: 'database.port' }]);
  assert.equal(report.errors.length, 1);
  const error = report.errors[0];
  assert.deepEqual(error.locations, [ancestorDeleteLoc]);
  assert.equal(error.relation.cause.deletedPath, 'database');
  assert.equal(error.relation.cause.location.line, 4);
  assert.deepEqual(report.compiled.value, {});
});

test('情形二扩展：删除后又在更上层重新写入，必备规则恢复通过且溯源到新声明', () => {
  const oldSet = loc('base.yaml', 12);
  const del = loc('overlay.yaml', 15);
  const reSet = loc('re-add.yaml', 7);
  const layers = [
    { name: 'base', operations: [{ op: 'set', path: ['database', 'port'], value: 5432, location: oldSet }] },
    { name: 'del', operations: [{ op: 'delete', path: ['database', 'port'], location: del }] },
    { name: 'readd', operations: [{ op: 'set', path: ['database', 'port'], value: 6543, location: reSet }] },
  ];
  const report = validateLayers(layers, [{ id: 'port-req', type: 'required', path: 'database.port' }]);
  assert.equal(report.ok, true, '最终存在即不应报缺失');
  assert.deepEqual(report.compiled.value.database.port, 6543);
  assert.deepEqual(report.compiled.getField('database.port').location, reSet);
});

test('题面情形三：一次校验中多条规则引用同一条声明，各自保留失败关系', () => {
  const scenario = createSharedDeclarationScenario();
  const report = validateLayers(scenario.layers, scenario.rules);

  assert.equal(report.ok, false);
  // 两条比较失败；第三条 100 >= 80 通过
  assert.equal(report.errors.length, 2);
  assert.equal(report.rules.length, 3);

  const byRuleId = new Map(report.errors.map((e) => [e.ruleId, e]));
  assert.ok(byRuleId.has('port-gte-min-port'));
  assert.ok(byRuleId.has('port-eq-expected-port'));

  const r1 = byRuleId.get('port-gte-min-port');
  assert.equal(r1.code, ERROR_CODES.COMPARE_FAILED);
  assert.equal(r1.relation.kind, 'compare');
  assert.equal(r1.relation.operator, 'gte');
  assert.equal(r1.relation.operatorSymbol, '>=');
  assert.equal(r1.relation.left.path, 'database.port');
  assert.equal(r1.relation.right.path, 'database.minPort');
  assert.equal(r1.relation.left.value, 80);
  assert.equal(r1.relation.right.value, 1024);
  assert.deepEqual(r1.locations, scenario.expected.failures[0].locations);

  const r2 = byRuleId.get('port-eq-expected-port');
  assert.equal(r2.relation.operator, 'eq');
  assert.equal(r2.relation.operatorSymbol, '==');
  assert.equal(r2.relation.right.path, 'database.expectedPort');
  assert.equal(r2.relation.right.value, 8080);
  assert.deepEqual(r2.locations, scenario.expected.failures[1].locations);

  // 同一条 database.port 声明位置出现在两条独立错误中
  for (const error of report.errors) {
    assert.ok(
      error.locations.some((l) => sameLocation(l, scenario.expected.sharedLocation)),
      `规则 ${error.ruleId} 必须保留共享声明 database.port 的位置`,
    );
    assert.ok(error.relation.left.location && sameLocation(error.relation.left.location, scenario.expected.sharedLocation));
  }

  // 两条错误的关系互不相同：右侧字段/操作符/另一侧位置都各自保留
  assert.notEqual(r1.relation.right.path, r2.relation.right.path);
  assert.notDeepEqual(r1.locations, r2.locations);

  const passing = report.rules.find((r) => r.ruleId === 'max-connections-gte-one');
  assert.equal(passing.ok, true);
  assert.equal(passing.errorCount, 0);
});

test('健康配置：所有规则通过，ok=true 且无错误', () => {
  const scenario = createHealthyScenario();
  const report = validateLayers(scenario.layers, scenario.rules);
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.equal(report.compiled.value.database.port, scenario.expected.finalPort);
  assert.equal(report.rules.every((r) => r.ok), true);
});

test('统一 validate 入口同时接受编译产物与 {layers,rules} 输入', () => {
  const scenario = createHealthyScenario();
  const compiled = compileLayers(scenario.layers);
  const fromCompiled = validate(compiled, scenario.rules);
  assert.equal(fromCompiled.ok, true);

  const fromObject = validate({ layers: scenario.layers, rules: scenario.rules });
  assert.equal(fromObject.ok, true);

  const fromArray = validate(scenario.layers, scenario.rules);
  assert.equal(fromArray.ok, true);
});
