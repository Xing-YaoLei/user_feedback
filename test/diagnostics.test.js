import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assemble,
  assembleSafe,
  createAssembler,
  AssemblyError,
  loadManifest,
  loadComponentsFromDirectory,
} from '../src/index.js';
import { fixturePath } from './helpers.js';

/**
 * 题面条款：“遇到跨组件引用环或未公开的项，返回涉及的导入别名和定义位置。”
 */

const cycleA = {
  name: 'team/cycle-a',
  version: '1.0.0',
  location: 'test/fixtures/cycle/a.json',
  dependencies: { b: 'team/cycle-b@1.0.0' },
  public: { x: { $ref: 'b.y' } },
};
const cycleB = {
  name: 'team/cycle-b',
  version: '1.0.0',
  location: 'test/fixtures/cycle/b.json',
  dependencies: { a: 'team/cycle-a@1.0.0' },
  public: { y: { $ref: 'a.x' } },
};
const cycleRoot = {
  name: 'team/cycle-root',
  version: '1.0.0',
  location: 'test/fixtures/cycle/root.json',
  dependencies: { a: 'team/cycle-a@1.0.0' },
  public: { x: { $ref: 'a.x' } },
};

function assertCycleDiagnostic(error) {
  assert.ok(error instanceof AssemblyError, '应抛出 AssemblyError');
  assert.equal(error.code, 'CYCLE_DETECTED');
  const details = error.details;

  // 环上涉及的导入别名（A 中声明的 b、B 中声明的 a）
  assert.deepEqual(details.aliases, ['b', 'a']);
  assert.ok(details.cycle);
  const edgeAliases = details.cycle.edges.map((edge) => edge.alias);
  assert.deepEqual(edgeAliases, ['b', 'a']);

  // 每条边都带别名、声明方与目标的 name@version 及定义位置
  const edgeB = details.cycle.edges.find((edge) => edge.alias === 'b');
  assert.ok(edgeB, '应包含别名 b 的边');
  assert.equal(edgeB.from.name, 'team/cycle-a');
  assert.equal(edgeB.from.version, '1.0.0');
  assert.equal(edgeB.to.name, 'team/cycle-b');
  assert.equal(edgeB.to.location, 'test/fixtures/cycle/b.json');
  assert.equal(edgeB.from.location, 'test/fixtures/cycle/a.json');

  const edgeA = details.cycle.edges.find((edge) => edge.alias === 'a');
  assert.equal(edgeA.from.name, 'team/cycle-b');
  assert.equal(edgeA.to.name, 'team/cycle-a');

  // 顶层位置集合包含两个组件定义文件
  assert.ok(details.locations.includes('test/fixtures/cycle/a.json'));
  assert.ok(details.locations.includes('test/fixtures/cycle/b.json'));

  // 错误可 JSON 序列化（CLI 依赖这一点）
  const json = JSON.stringify(error.toJSON());
  assert.match(json, /CYCLE_DETECTED/);
  assert.match(json, /test\/fixtures\/cycle\/a\.json/);
  return true;
}

test('跨组件环（内联数据）：图分析阶段报错且携带别名与定义位置', () => {
  assert.throws(() => assemble(cycleRoot, [cycleA, cycleB]), assertCycleDiagnostic);
});

test('跨组件环（仓库夹具文件）：加载真实 JSON 后诊断中的 location 为文件路径', () => {
  const root = loadManifest(fixturePath('cycle', 'root.json'));
  const registry = loadComponentsFromDirectory(fixturePath('cycle'));
  assert.throws(() => assemble(root, registry), assertCycleDiagnostic);
});

test('关闭图校验时，求值期环防护仍给出同样的别名/位置诊断', () => {
  const assembler = createAssembler({ registry: [cycleA, cycleB] });
  assert.throws(
    () => assembler.assemble(cycleRoot, { validateGraph: false }),
    (error) => {
      assert.equal(error.code, 'CYCLE_DETECTED');
      assert.deepEqual(error.details.aliases, ['b', 'a']);
      assert.ok(JSON.stringify(error.details).includes('test/fixtures/cycle/b.json'));
      return true;
    },
  );
});

test('assembleSafe 把环错误作为结构化结果返回而不是抛出', () => {
  const safe = assembleSafe(cycleRoot, [cycleA, cycleB]);
  assert.equal(safe.ok, false);
  assert.equal(safe.error.code, 'CYCLE_DETECTED');
  assert.deepEqual(safe.error.details.aliases, ['b', 'a']);
});

test('访问目标组件的私有项：ITEM_NOT_PUBLIC 携带导入别名与私有项定义位置', () => {
  const db = {
    name: 'infra/secret-db',
    version: '1.0.0',
    location: 'test/fixtures/private/db.json',
    private: { timeout: 9000, token: 's3cr3t' },
    public: { host: 'db.example.com', pool: { size: 4 } },
  };
  const root = {
    name: 'team/private-root',
    version: '1.0.0',
    location: 'test/fixtures/private/root.json',
    dependencies: { db: 'infra/secret-db@1.0.0' },
    public: { timeoutProbe: { $ref: 'db.timeout' } },
  };

  assert.throws(() => assemble(root, [db]), (error) => {
    assert.equal(error.code, 'ITEM_NOT_PUBLIC');
    const d = error.details;
    assert.equal(d.reference, 'db.timeout');
    assert.equal(d.importAlias, 'db'); // 涉及的导入别名
    assert.equal(d.requestedKey, 'timeout');
    // 别名声明方（引用写入处）的定义位置
    assert.equal(d.declaredIn.name, 'team/private-root');
    assert.equal(d.declaredIn.location, 'test/fixtures/private/root.json');
    // 目标版本与私有项的定义位置
    assert.equal(d.target.name, 'infra/secret-db');
    assert.equal(d.target.version, '1.0.0');
    assert.equal(d.definition.visibility, 'private');
    assert.equal(d.definition.key, 'timeout');
    assert.equal(d.definition.component.name, 'infra/secret-db');
    assert.equal(d.definition.location, 'test/fixtures/private/db.json#/private/timeout');
    return true;
  });

  // 另一个私有键 token 同样被拒
  const rootToken = { ...root, public: { probe: { $ref: 'db.token' } } };
  assert.throws(() => assemble(rootToken, [db]), (error) => {
    assert.equal(error.code, 'ITEM_NOT_PUBLIC');
    assert.equal(error.details.definition.location, 'test/fixtures/private/db.json#/private/token');
    return true;
  });
});

test('私有项越界诊断对仓库 JSON 夹具同样成立', () => {
  const root = loadManifest(fixturePath('private', 'root.json'));
  const registry = loadComponentsFromDirectory(fixturePath('private'));
  const safe = assembleSafe(root, registry);
  assert.equal(safe.ok, false);
  assert.equal(safe.error.code, 'ITEM_NOT_PUBLIC');
  assert.equal(safe.error.details.importAlias, 'db');
  assert.match(safe.error.details.definition.location, /private\/timeout$/);
});

test('访问目标组件不存在的公开项：ITEM_NOT_FOUND 带目标定义位置', () => {
  const db = {
    name: 'infra/db',
    version: '1.0.0',
    location: 'components/db.json',
    private: { timeout: 8000 },
    public: { host: 'x' },
  };
  const root = {
    name: 'team/root',
    version: '1.0.0',
    dependencies: { db: 'infra/db@1.0.0' },
    public: { probe: { $ref: 'db.missingKey' } },
  };
  assert.throws(() => assemble(root, [db]), (error) => {
    assert.equal(error.code, 'ITEM_NOT_FOUND');
    assert.equal(error.details.importAlias, 'db');
    assert.equal(error.details.requestedKey, 'missingKey');
    assert.equal(error.details.definition.visibility, 'public');
    assert.equal(error.details.definition.location, 'components/db.json#/public/missingKey');
    return true;
  });
});

test('依赖的目标版本未注册：COMPONENT_NOT_FOUND 带别名与声明位置', () => {
  const root = {
    name: 'team/root',
    version: '1.0.0',
    location: 'root.json',
    dependencies: { ghost: 'nowhere/ghost@9.9.9' },
    public: { x: { $ref: 'ghost.x' } },
  };
  assert.throws(() => assemble(root, []), (error) => {
    assert.equal(error.code, 'COMPONENT_NOT_FOUND');
    assert.equal(error.details.importAlias, 'ghost');
    assert.equal(error.details.declaredIn.location, 'root.json');
    assert.deepEqual(error.details.target, { name: 'nowhere/ghost', version: '9.9.9' });
    return true;
  });
});

test('深路径中断：REFERENCE_PATH_NOT_FOUND 指出中断段与所属公开项位置', () => {
  const comp = {
    name: 'x/c',
    version: '1.0.0',
    location: 'c.json',
    public: { config: { host: 'localhost' } },
  };
  const root = {
    name: 'x/r',
    version: '1.0.0',
    dependencies: { c: 'x/c@1.0.0' },
    public: { probe: { $ref: 'c.config.port' } },
  };
  assert.throws(() => assemble(root, [comp]), (error) => {
    assert.equal(error.code, 'REFERENCE_PATH_NOT_FOUND');
    assert.equal(error.details.failedSegment, 'port');
    assert.deepEqual(error.details.path, ['config', 'port']);
    assert.equal(error.details.definition.key, 'config');
    return true;
  });
});

test('组件内自有引用指向不存在的项：ITEM_NOT_FOUND 且提示使用别名', () => {
  const root = {
    name: 'team/root',
    version: '1.0.0',
    public: { x: { $ref: 'noSuchItem' } },
  };
  assert.throws(() => assemble(root, []), (error) => {
    assert.equal(error.code, 'ITEM_NOT_FOUND');
    assert.equal(error.details.requestedKey, 'noSuchItem');
    assert.match(error.message, /dependencies 中声明本地别名/);
    return true;
  });
});

test('组件内自引用环（同一项递归引用自身）报 CYCLE_DETECTED', () => {
  const root = {
    name: 'team/self-cycle',
    version: '1.0.0',
    public: { a: { $ref: 'b' }, b: { $ref: 'a' } },
  };
  assert.throws(() => assemble(root, []), (error) => {
    assert.equal(error.code, 'CYCLE_DETECTED');
    assert.equal(error.details.cycle.scope, 'within-component-item');
    return true;
  });
});
