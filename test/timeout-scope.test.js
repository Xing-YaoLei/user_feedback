import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assemble, assembleSafe, createAssembler } from '../src/index.js';
import { timeoutComponents } from './helpers.js';

/**
 * 题面核心条款：
 * “给两个都有私有字段 timeout 的组件组合后，各自的公开值还应使用定义方的 timeout。”
 * 以及“引用应在定义它的组件内解析，调用方只能通过显式导入拿到目标版本的公开项”。
 */
test('两个都含私有 timeout 的组件组合：公开值各自使用定义方 timeout（词法解析）', () => {
  const { app, api, db } = timeoutComponents();
  const result = assemble(app, [api, db]);

  assert.equal(result.ok, true);

  // API 组件公开的 client.timeout 必须是 api 自己的私有 timeout=5000
  assert.equal(result.values.apiClient.timeout, 5000);
  assert.equal(result.values.apiClient.retries, 3);
  // DB 组件公开的 pool.idleTimeout 必须是 db 自己的私有 timeout=8000
  assert.equal(result.values.dbPool.idleTimeout, 8000);
  // 根 app 自己也有私有 timeout=1，证明不存在“全局 timeout 串味”
  assert.equal(result.values.appOwnTimeout, 1);

  // 直接以每个组件为根单独组装，定义方 timeout 同样正确
  const apiOnly = assemble(api, [db]);
  assert.equal(apiOnly.values.client.timeout, 5000);
  assert.equal(apiOnly.values.timeout, 5000);

  const dbOnly = assemble(db, [api]);
  assert.equal(dbOnly.values.pool.idleTimeout, 8000);
  assert.equal(dbOnly.values.timeout, 8000);

  // 完整快照，锁定求值结果结构
  assert.deepEqual(result.values, {
    apiClient: { service: 'api', timeout: 5000, retries: 3 },
    dbPool: { max: 10, idleTimeout: 8000 },
    appOwnTimeout: 1,
  });
});

test('跨组件引用的私有字段不会被调用方作用域捕获（A/B 同名私有字段）', () => {
  const a = {
    name: 'team/a',
    version: '1.0.0',
    location: 'components/a.json',
    private: { name: 'A-OWN-PRIVATE' },
    public: {
      greet: { message: { $ref: 'name' } },
    },
  };
  const b = {
    name: 'team/b',
    version: '1.0.0',
    location: 'components/b.json',
    private: { name: 'B-OWN-PRIVATE' },
    public: {
      ownMessage: { $ref: 'name' },
      aMessage: { $ref: 'a.greet.message' },
    },
    dependencies: { a: 'team/a@1.0.0' },
  };

  const result = assemble(b, [a]);
  assert.equal(result.values.ownMessage, 'B-OWN-PRIVATE');
  assert.equal(result.values.aMessage, 'A-OWN-PRIVATE');
});

test('调用方不能绕过显式导入直接访问目标组件的私有项（这里验证合法公开路径可用）', () => {
  const db = {
    name: 'infra/db',
    version: '1.0.0',
    private: { timeout: 8000, token: 'TOP-SECRET' },
    public: { host: 'db.internal', pool: { size: 8 } },
  };
  const root = {
    name: 'team/root',
    version: '1.0.0',
    public: { host: { $ref: 'db.host' }, pool: { $ref: 'db.pool' } },
    dependencies: { db: 'infra/db@1.0.0' },
  };
  const result = assemble(root, [db]);
  assert.equal(result.values.host, 'db.internal');
  assert.deepEqual(result.values.pool, { size: 8 });
  // 私有 token 从未被任何公开项引用，不应出现在求值结果中
  assert.equal(JSON.stringify(result.values).includes('TOP-SECRET'), false);
});

test('支持 $ref 深路径、数组下标、整串模板与串内插值', () => {
  const comp = {
    name: 'x/data',
    version: '1.0.0',
    private: { factor: 2 },
    public: {
      list: [{ id: 1, label: 'first' }, { id: 2, label: 'second' }],
      doubled: { $ref: 'factor' },
      exactTemplate: '{{ factor }}',
      sentence: 'factor={{factor}}; second={{list[1].label}}',
      nested: { deep: { value: 42 } },
    },
  };
  const root = {
    name: 'x/root',
    version: '1.0.0',
    dependencies: { d: 'x/data@1.0.0' },
    public: {
      arrayIndex: { $ref: 'd.list[1].id' },
      deep: { $ref: 'd.nested.deep.value' },
      localDoubled: { $ref: 'd.doubled' },
      exact: { $ref: 'd.exactTemplate' },
      sentence: { $ref: 'd.sentence' },
    },
  };
  const result = assemble(root, [comp]);
  assert.equal(result.values.arrayIndex, 2);
  assert.equal(result.values.deep, 42);
  assert.equal(result.values.localDoubled, 2);
  assert.equal(result.values.exact, 2); // 整串模板返回原始标量
  assert.equal(result.values.sentence, 'factor=2; second=second');
});

test('函数型项通过绑定定义方作用域的 scope.resolve 求值（适配器扩展）', () => {
  const comp = {
    name: 'x/fn',
    version: '1.0.0',
    private: { timeout: 250 },
    public: {
      computed: (scope) => scope.resolve('timeout') * 4,
      viaDependencyScope: (scope) => {
        const db = scope.dependency('db');
        return db.pool.idleTimeout;
      },
    },
    dependencies: { db: 'infra/db@1.0.0' },
  };
  const db = {
    name: 'infra/db',
    version: '1.0.0',
    private: { timeout: 750 },
    public: { pool: { idleTimeout: { $ref: 'timeout' } } },
  };
  const result = assemble(comp, [comp, db]);
  assert.equal(result.values.computed, 1000);
  assert.equal(result.values.viaDependencyScope, 750);
});

test('assembleSafe 成功时返回带 ok:true 的同一结果', () => {
  const { app, api, db } = timeoutComponents();
  const safe = assembleSafe(app, [api, db]);
  assert.equal(safe.ok, true);
  assert.equal(safe.values.apiClient.timeout, 5000);
});

test('可控时钟注入到 meta.assembledAt（不依赖真实时间）', () => {
  const fixed = new Date('2026-02-03T04:05:06.000Z');
  const assembler = createAssembler({
    registry: [{ name: 'x/simple', version: '1.0.0', public: { ok: true } }],
    now: () => fixed,
  });
  const result = assembler.assemble({ name: 'x/simple', version: '1.0.0' });
  assert.equal(result.meta.assembledAt, '2026-02-03T04:05:06.000Z');
  assert.equal(result.meta.engine, 'config-pack-assembler');
});

test('默认时钟产出可解析的 ISO 时间戳', () => {
  const result = assemble({ name: 'x/simple', version: '1.0.0', public: { ok: 1 } }, []);
  const parsed = new Date(result.meta.assembledAt);
  assert.ok(!Number.isNaN(parsed.getTime()));
  assert.ok(Math.abs(Date.now() - parsed.getTime()) < 5000);
});
