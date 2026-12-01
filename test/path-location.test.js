'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parsePath,
  formatPath,
  readPath,
  normalizeLocation,
  parseLocationString,
  formatLocation,
  sameLocation,
  dedupeLocations,
} = require('../src/index.js');

test('parsePath 接受数组、点分字符串与方括号下标', () => {
  assert.deepEqual(parsePath(['a', 1, 'b']), ['a', '1', 'b']);
  assert.deepEqual(parsePath('database.port'), ['database', 'port']);
  assert.deepEqual(parsePath('services[0].name'), ['services', '0', 'name']);
  assert.deepEqual(parsePath("a['b-c'].d"), ['a', 'b-c', 'd']);
  assert.deepEqual(parsePath('a["b.c"]'), ['a', 'b.c']);
  assert.deepEqual(parsePath(null), []);
  assert.throws(() => parsePath('a..b'), /无法解析路径/);
  assert.throws(() => parsePath(123), /不支持的路径类型/);
});

test('formatPath 数字段渲染为下标，特殊键加引号', () => {
  assert.equal(formatPath(['database', 'port']), 'database.port');
  assert.equal(formatPath(['services', 1, 'name']), 'services[1].name');
  assert.equal(formatPath(['a', 'b-c']), 'a["b-c"]');
});

test('readPath 在普通对象与数组上读取，缺失返回 found:false', () => {
  const root = { db: { port: 1 }, list: [{ name: 'a' }] };
  assert.deepEqual(readPath(root, ['db', 'port']), { found: true, value: 1 });
  assert.deepEqual(readPath(root, ['list', 0, 'name']), { found: true, value: 'a' });
  assert.equal(readPath(root, ['db', 'host']).found, false);
  assert.equal(readPath(root, ['list', 5]).found, false);
  assert.equal(readPath(null, ['a']).found, false);
});

test('normalizeLocation 支持对象别名、字符串与层文件回退', () => {
  assert.deepEqual(
    normalizeLocation({ file: 'a.yaml', line: 3, col: 7 }),
    { file: 'a.yaml', line: 3, column: 7 },
  );
  assert.deepEqual(
    normalizeLocation({ path: 'b.yaml', startLine: 12, startColumn: 2 }),
    { file: 'b.yaml', line: 12, column: 2 },
  );
  assert.deepEqual(normalizeLocation('c.yaml:20:9'), { file: 'c.yaml', line: 20, column: 9 });
  assert.deepEqual(parseLocationString('d.yaml:4'), { file: 'd.yaml', line: 4 });
  assert.deepEqual(normalizeLocation({ line: 5 }, 'fallback.yaml'), { file: 'fallback.yaml', line: 5 });
  assert.deepEqual(normalizeLocation(null, 'only-file.yaml'), { file: 'only-file.yaml' });
  assert.equal(normalizeLocation(null), null);
});

test('formatLocation / sameLocation / dedupeLocations', () => {
  assert.equal(formatLocation({ file: 'f.yaml', line: 1, column: 2 }), 'f.yaml:1:2');
  assert.equal(formatLocation({ file: 'f.yaml', line: 1 }), 'f.yaml:1');
  assert.equal(formatLocation({ file: 'f.yaml' }), 'f.yaml');
  assert.ok(sameLocation({ file: 'f', line: 1, column: 2 }, { file: 'f', line: 1, column: 2 }));
  assert.ok(!sameLocation({ file: 'f', line: 1 }, { file: 'f', line: 2 }));

  const a = { file: 'f', line: 1, column: 1 };
  const b = { file: 'f', line: 1, column: 1 };
  const c = { file: 'g', line: 2 };
  assert.deepEqual(dedupeLocations([a, b, c, null]), [a, c]);
});
