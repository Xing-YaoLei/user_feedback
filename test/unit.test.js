import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePath,
  isRefMarker,
  exactTemplateExpression,
  parseVersionedRef,
  normalizeComponent,
  MemoryRegistry,
  AssemblyError,
} from '../src/index.js';

test('parsePath 支持点分键与数组下标', () => {
  assert.deepEqual(parsePath('timeout'), ['timeout']);
  assert.deepEqual(parsePath('db.pool.idleTimeout'), ['db', 'pool', 'idleTimeout']);
  assert.deepEqual(parsePath('list[0].id'), ['list', '0', 'id']);
  assert.deepEqual(parsePath('matrix[2][1]'), ['matrix', '2', '1']);
  assert.deepEqual(parsePath('  a.b  '), ['a', 'b']);
});

test('parsePath 拒绝空表达式与非法段', () => {
  assert.throws(() => parsePath(''), AssemblyError);
  assert.throws(() => parsePath('a..b'), /空路径段/);
  assert.throws(() => parsePath('a[b]'), /非法/);
  assert.throws(() => parsePath(42), /必须是字符串/);
});

test('isRefMarker 只认单一 $ref 键对象', () => {
  assert.equal(isRefMarker({ $ref: 'a.b' }), true);
  assert.equal(isRefMarker({ $ref: 'a.b', extra: 1 }), false);
  assert.equal(isRefMarker({ $ref: 1 }), false);
  assert.equal(isRefMarker([{ $ref: 'a' }]), false);
  assert.equal(isRefMarker(null), false);
  assert.equal(isRefMarker({ other: 1 }), false);
});

test('exactTemplateExpression 识别整串模板', () => {
  assert.equal(exactTemplateExpression('{{ db.timeout }}'), 'db.timeout');
  assert.equal(exactTemplateExpression('  {{x}}  '), 'x');
  assert.equal(exactTemplateExpression('api={{x}}'), null);
  assert.equal(exactTemplateExpression('plain'), null);
});

test('parseVersionedRef 解析普通名与作用域名', () => {
  assert.deepEqual(parseVersionedRef('team/db@2.1.0'), { name: 'team/db', version: '2.1.0' });
  assert.deepEqual(parseVersionedRef('@scope/name@1.2.3'), { name: '@scope/name', version: '1.2.3' });
  assert.deepEqual(parseVersionedRef({ name: 'a/b', version: '3' }), { name: 'a/b', version: '3' });
  assert.throws(() => parseVersionedRef('no-version'), /name@version/);
  assert.throws(() => parseVersionedRef('@1.0.0'), /无法解析/);
  assert.throws(() => parseVersionedRef({ version: '1' }), /name 与 version/);
});

test('normalizeComponent 兼容 imports/exports/items 等宽容字段名', () => {
  const normalized = normalizeComponent({
    id: 'x/y',
    ver: '0.1.0',
    imports: { a: 'x/y@0.1.0' },
    exports: { k: 1 },
    internal: { secret: 2 },
  }, 'some/file.json');
  assert.equal(normalized.name, 'x/y');
  assert.equal(normalized.version, '0.1.0');
  assert.equal(normalized.dependencies.a, 'x/y@0.1.0');
  assert.deepEqual(normalized.public, { k: 1 });
  assert.deepEqual(normalized.private, { secret: 2 });
  assert.equal(normalized.location, 'some/file.json');

  assert.throws(() => normalizeComponent({ name: 'x' }), /name 与 version/);
  assert.throws(() => normalizeComponent({ name: 'x', version: '1', public: [] }), /对象映射/);
});

test('MemoryRegistry 按 name@version 精确存取且不同版本互不覆盖', () => {
  const registry = new MemoryRegistry([
    { name: 'lib/x', version: '1.0.0', public: { v: 'one' } },
    { name: 'lib/x', version: '2.0.0', public: { v: 'two' } },
  ]);
  assert.equal(registry.size(), 2);
  assert.equal(registry.get('lib/x', '1.0.0').public.v, 'one');
  assert.equal(registry.get('lib/x', '2.0.0').public.v, 'two');
  assert.throws(() => registry.get('lib/x', '9.9.9'), (error) => {
    assert.equal(error.code, 'COMPONENT_NOT_FOUND');
    assert.deepEqual(error.details.target, { name: 'lib/x', version: '9.9.9' });
    return true;
  });
});
