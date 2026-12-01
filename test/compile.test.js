'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { compileLayers, CompileError } = require('../src/index.js');
const { loc } = require('../fixtures/headline.js');

test('set 标量覆盖：后层覆盖前层，溯源指向最终生效的操作位置', () => {
  const first = loc('base.yaml', 10, 2);
  const second = loc('prod.yaml', 22, 4);
  const compiled = compileLayers([
    {
      name: 'base',
      operations: [{ op: 'set', path: ['db', 'port'], value: 5432, location: first }],
    },
    {
      name: 'prod',
      operations: [{ op: 'set', path: 'db.port', value: 6543, location: second }],
    },
  ]);

  assert.deepEqual(compiled.value, { db: { port: 6543 } });
  const field = compiled.getField('db.port');
  assert.equal(field.present, true);
  assert.equal(field.value, 6543);
  assert.deepEqual(field.location, second);
  assert.equal(field.ref.op, 'set');
  assert.equal(field.ref.layerName, 'prod');
  assert.equal(field.ref.seq, 1);

  // 被覆盖的旧操作仍保留在操作流水里，但不再是最终字段的参与声明
  assert.equal(compiled.operations.length, 2);
  assert.deepEqual(compiled.operations[0].location, first);
  assert.deepEqual(compiled.operations[1].location, second);
});

test('set 支持点分路径字符串、位置字符串与层 source 缺省文件', () => {
  const compiled = compileLayers([
    {
      name: 'layer',
      source: 'config/default.yaml',
      operations: [
        { op: 'set', path: 'a.b.c', value: 1, location: 'config/default.yaml:5:9' },
        { op: 'set', path: 'a.b.d', value: 2, line: 8, column: 3 }, // 扁平位置字段，文件取层 source
        { op: 'set', path: ['x'], value: 3, location: { line: 11 } }, // 仅行号，文件回退 source
      ],
    },
  ]);
  assert.deepEqual(compiled.value, { a: { b: { c: 1, d: 2 } }, x: 3 });
  assert.deepEqual(compiled.getField('a.b.c').location, { file: 'config/default.yaml', line: 5, column: 9 });
  assert.deepEqual(compiled.getField('a.b.d').location, { file: 'config/default.yaml', line: 8, column: 3 });
  assert.deepEqual(compiled.getField('x').location, { file: 'config/default.yaml', line: 11 });
});

test('set 写入对象会展开为可逐字段溯源的节点树，后代 set 只覆盖自己的叶子', () => {
  const bulkLoc = loc('base.yaml', 1, 1);
  const leafLoc = loc('overlay.yaml', 3, 1);
  const compiled = compileLayers([
    {
      operations: [
        { op: 'set', path: 'db', value: { host: 'localhost', port: 5432, tls: { enabled: true } }, location: bulkLoc },
      ],
    },
    {
      operations: [{ op: 'set', path: 'db.port', value: 6543, location: leafLoc }],
    },
  ]);
  assert.deepEqual(compiled.value.db, { host: 'localhost', port: 6543, tls: { enabled: true } });
  assert.deepEqual(compiled.getField('db.host').location, bulkLoc);
  assert.deepEqual(compiled.getField('db.tls.enabled').location, bulkLoc);
  assert.deepEqual(compiled.getField('db.port').location, leafLoc);
});

test('append 跨层累加，元素按最终顺序携带各自操作位置', () => {
  const a = loc('a.yaml', 1);
  const b = loc('b.yaml', 2);
  const c = loc('c.yaml', 3);
  const compiled = compileLayers([
    { operations: [{ op: 'append', path: 'items', value: { name: 'a' }, location: a }] },
    { operations: [{ op: 'append', path: 'items', value: { name: 'b' }, location: b }] },
    { operations: [{ op: 'append', path: 'items', value: { name: 'c' }, location: c }] },
  ]);
  assert.deepEqual(compiled.value.items.map((i) => i.name), ['a', 'b', 'c']);
  const listing = compiled.listElements('items');
  assert.equal(listing.isList, true);
  assert.deepEqual(listing.elements.map((e) => e.index), [0, 1, 2]);
  assert.deepEqual(listing.elements.map((e) => e.location), [a, b, c]);
  assert.deepEqual(listing.elements.map((e) => e.path), ['items[0]', 'items[1]', 'items[2]']);
});

test('append 到尚不存在的列表会自动创建；append 到标量路径抛出 CompileError', () => {
  const ok = compileLayers([{ operations: [{ op: 'append', path: 'newList', value: 1, location: loc('x', 1) }] }]);
  assert.deepEqual(ok.value, { newList: [1] });

  assert.throws(
    () =>
      compileLayers([
        { operations: [{ op: 'set', path: 'notList', value: 'scalar', location: loc('x', 1) }] },
        { operations: [{ op: 'append', path: 'notList', value: 2, location: loc('y', 2) }] },
      ]),
    (error) => error instanceof CompileError && error.code === 'append-to-non-list',
  );
});

test('delete 字段移除最终值，墓碑位置即删除操作；explainMissing 给出原因', () => {
  const setLoc = loc('base.yaml', 10);
  const delLoc = loc('edit.yaml', 20, 7);
  const compiled = compileLayers([
    { operations: [{ op: 'set', path: ['a', 'b'], value: 1, location: setLoc }] },
    { operations: [{ op: 'delete', path: ['a', 'b'], location: delLoc }] },
  ]);
  assert.deepEqual(compiled.value, { a: {} });
  const field = compiled.getField('a.b');
  assert.equal(field.present, false);
  assert.equal(field.ref, null);
  assert.deepEqual(field.cause.location, delLoc);
  assert.equal(field.cause.kind, 'delete');
  assert.equal(field.cause.deletedPath, 'a.b');

  const missing = compiled.explainMissing('a.b');
  assert.equal(missing.declaration.op, 'delete');
  assert.deepEqual(missing.location, delLoc);

  assert.equal(compiled.deletions.length, 1);
  assert.equal(compiled.deletions[0].kind, 'field');
  assert.equal(compiled.deletions[0].existed, true);
});

test('delete 祖先字段时，后代缺失原因指向祖先删除操作', () => {
  const del = loc('root-delete.yaml', 9);
  const compiled = compileLayers([
    { operations: [{ op: 'set', path: 'db.port', value: 1, location: loc('base', 1) }] },
    { operations: [{ op: 'delete', path: 'db', location: del }] },
  ]);
  assert.deepEqual(compiled.value, {});
  const cause = compiled.explainMissing('db.port');
  assert.equal(cause.deletedPath, 'db');
  assert.deepEqual(cause.location, del);
});

test('delete 选择器只删除匹配的列表元素，其余元素与位置保留', () => {
  const l1 = loc('base.yaml', 1);
  const l2 = loc('base.yaml', 2);
  const l3 = loc('base.yaml', 3);
  const del = loc('clean.yaml', 5);
  const compiled = compileLayers([
    {
      operations: [
        { op: 'append', path: 'svcs', value: { name: 'api', tier: 'old' }, location: l1 },
        { op: 'append', path: 'svcs', value: { name: 'api', tier: 'keep' }, location: l2 },
        { op: 'append', path: 'svcs', value: { name: 'worker', tier: 'old' }, location: l3 },
      ],
    },
    { operations: [{ op: 'delete', path: 'svcs', match: { tier: 'old' }, location: del }] },
  ]);
  // 两个 tier=old 被删除（api/old 与 worker/old），api/keep 保留
  assert.deepEqual(compiled.value.svcs, [{ name: 'api', tier: 'keep' }]);
  const listing = compiled.listElements('svcs');
  assert.equal(listing.elements.length, 1);
  assert.equal(listing.deadCount, 2);
  assert.deepEqual(listing.elements[0].location, l2);
  const deletionRecord = compiled.deletions[0];
  assert.equal(deletionRecord.kind, 'element-selector');
  assert.equal(deletionRecord.removed, 2);
});

test('delete 支持数字下标删除列表元素', () => {
  const compiled = compileLayers([
    {
      operations: [
        { op: 'append', path: 'list', value: 0, location: loc('a', 1) },
        { op: 'append', path: 'list', value: 1, location: loc('a', 2) },
        { op: 'append', path: 'list', value: 2, location: loc('a', 3) },
        { op: 'delete', path: ['list', 1], location: loc('b', 4) },
      ],
    },
  ]);
  assert.deepEqual(compiled.value.list, [0, 2]);
  assert.equal(compiled.listElements('list').elements.map((e) => e.value).join(','), '0,2');
});

test('delete 后重新 append 同名元素：列表重建语义下最终只含新元素', () => {
  const oldLoc = loc('base.yaml', 1);
  const delLoc = loc('del.yaml', 2);
  const newLoc = loc('new.yaml', 3);
  const compiled = compileLayers([
    { operations: [{ op: 'append', path: 'svcs', value: { name: 'dup' }, location: oldLoc }] },
    { operations: [{ op: 'delete', path: 'svcs', match: { name: 'dup' }, location: delLoc }] },
    { operations: [{ op: 'append', path: 'svcs', value: { name: 'dup', rev: 2 }, location: newLoc }] },
  ]);
  assert.deepEqual(compiled.value.svcs, [{ name: 'dup', rev: 2 }]);
  assert.deepEqual(compiled.listElements('svcs').elements[0].location, newLoc);
});

test('编译对输入值做隔离：修改产物不影响再次编译结果', () => {
  const input = [
    { operations: [{ op: 'set', path: 'obj', value: { nested: { n: 1 }, arr: [1, 2] }, location: loc('f', 1) }] },
  ];
  const first = compileLayers(input);
  first.value.obj.nested.n = 999;
  first.value.obj.arr.push(3);
  const second = compileLayers(input);
  assert.deepEqual(second.value.obj, { nested: { n: 1 }, arr: [1, 2] });
});

test('层顺序：显式 order 生效；非法操作与坏路径抛出带位置的 CompileError', () => {
  const byOrder = compileLayers([
    { name: 'upper', order: 2, operations: [{ op: 'set', path: 'k', value: 'upper', location: loc('u', 1) }] },
    { name: 'lower', order: 1, operations: [{ op: 'set', path: 'k', value: 'lower', location: loc('l', 1) }] },
  ]);
  assert.equal(byOrder.value.k, 'upper');
  assert.equal(byOrder.layers[0].name, 'lower');

  assert.throws(
    () => compileLayers([{ operations: [{ op: 'frobnicate', path: 'k', value: 1 }] }]),
    /不受支持/,
  );
  assert.throws(
    () => compileLayers([{ operations: [{ op: 'set', path: 'a..b', value: 1 }] }]),
    /无法解析路径/,
  );
});
