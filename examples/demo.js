'use strict';

/**
 * 可运行示例：node examples/demo.js
 * 自检模式：node examples/demo.js --check  （用真实断言核验题面三个关键情形，失败非零退出）
 *
 * 数据来自 fixtures/headline.js（可控内存数据，位置均为构造的编辑处锚点）。
 */

const assert = require('node:assert/strict');
const path = require('node:path');

const {
  validateLayers,
  formatReport,
  formatError,
  createEditorLocator,
  sameLocation,
  ERROR_CODES,
} = require('../src/index.js');
const {
  createUniqueReaddScenario,
  createRequiredDeleteScenario,
  createSharedDeclarationScenario,
  createHealthyScenario,
} = require('../fixtures/headline.js');

const CHECK_MODE = process.argv.includes('--check');

function runScenario(scenario) {
  const report = validateLayers(scenario.layers, scenario.rules);
  return report;
}

function printWalkthrough(scenario, report) {
  console.log('═'.repeat(72));
  console.log(`场景：${scenario.title}`);
  console.log(`数据：fixtures/headline.js#${scenario.key}`);
  console.log('─'.repeat(72));
  if (report.ok) {
    console.log(formatReport(report));
    console.log('');
    return;
  }
  console.log(`校验未通过：共 ${report.errors.length} 个错误`);
  // 模拟配置编辑页：用可注入的定位适配器为每条错误打开全部参与位置
  const locator = createEditorLocator();
  report.errors.forEach((error, index) => {
    console.log(`--- 错误 ${index + 1} ---`);
    console.log(formatError(error));
    for (const jump of locator.openError(error, { all: true })) {
      console.log(`  ↳ 编辑页跳转 [${error.ruleId}] ${jump.target}（${jump.role}）`);
    }
  });
  console.log('');
}

/** 自检：把题面硬性不变量用真实断言跑一遍。 */
function selfCheck() {
  // 情形一
  const s1 = createUniqueReaddScenario();
  const r1 = runScenario(s1);
  assert.equal(r1.ok, false);
  assert.equal(r1.errors.length, 1);
  const e1 = r1.errors[0];
  assert.equal(e1.code, ERROR_CODES.DUPLICATE_NAME);
  assert.deepEqual(e1.locations, s1.expected.liveLocations);
  for (const loc of e1.locations) {
    assert.ok(!sameLocation(loc, s1.expected.deletedOldLocation));
    assert.ok(!sameLocation(loc, s1.expected.deleteOperationLocation));
  }
  assert.deepEqual(r1.compiled.value.services, s1.expected.finalServices);

  // 情形二
  const s2 = createRequiredDeleteScenario();
  const r2 = runScenario(s2);
  assert.equal(r2.errors.length, 1);
  const e2 = r2.errors[0];
  assert.equal(e2.code, ERROR_CODES.REQUIRED_MISSING);
  assert.deepEqual(e2.locations, [s2.expected.deleteLocation]);
  assert.equal(e2.relation.cause.deletedPath, 'database.port');

  // 情形三
  const s3 = createSharedDeclarationScenario();
  const r3 = runScenario(s3);
  assert.equal(r3.errors.length, 2);
  const byId = new Map(r3.errors.map((e) => [e.ruleId, e]));
  assert.deepEqual(byId.get('port-gte-min-port').locations, s3.expected.failures[0].locations);
  assert.deepEqual(byId.get('port-eq-expected-port').locations, s3.expected.failures[1].locations);
  for (const e of r3.errors) {
    assert.ok(e.locations.some((l) => sameLocation(l, s3.expected.sharedLocation)));
  }

  // 健康情形
  const s4 = createHealthyScenario();
  const r4 = runScenario(s4);
  assert.equal(r4.ok, true, formatReport(r4));

  console.log('demo --check：全部关键不变量断言通过（4 个场景，3 个失败情形 + 1 个健康情形）');
}

function main() {
  if (CHECK_MODE) {
    selfCheck();
    return;
  }

  const scenarios = [
    createUniqueReaddScenario(),
    createRequiredDeleteScenario(),
    createSharedDeclarationScenario(),
    createHealthyScenario(),
  ];
  for (const scenario of scenarios) {
    printWalkthrough(scenario, runScenario(scenario));
  }

  console.log('─'.repeat(72));
  console.log('模块入口：const { validateLayers } = require(' + JSON.stringify(path.join('..', 'src', 'index.js')) + ')');
  console.log('测试：npm test    自检：npm run check');
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error('demo 执行失败：', error);
    process.exitCode = 1;
  }
}

module.exports = { main, selfCheck };
