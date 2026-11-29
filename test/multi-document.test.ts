import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loadSchema, validate } from '../src/index.ts';
import type { LoadSchemaOptions, RawSchema, ValidationResult } from '../src/index.ts';

/** 多文档编译辅助：所有用例的文档集合都应加载成功，失败时打印原因。 */
function compileDocs(documents: Record<string, RawSchema>, entry: string) {
  const loaded = loadSchema({ documents, entry } satisfies LoadSchemaOptions);
  assert.equal(loaded.ok, true, loaded.ok ? '' : JSON.stringify(loaded.errors, null, 2));
  return loaded.schema;
}

/**
 * 两份都含 $defs/node 的公共文档。
 * doc-a 的 node 要求 value:integer；doc-b 的 node 要求 label:string，
 * 同名片段在各自文档内独立解析、互不串用。
 */
function twoNodeDocuments(): Record<string, RawSchema> {
  return {
    'doc-a': {
      $defs: {
        node: {
          type: 'object',
          properties: { value: { type: 'integer' } },
          required: ['value'],
        },
      },
    },
    'doc-b': {
      $defs: {
        node: {
          type: 'object',
          properties: { label: { type: 'string' } },
          required: ['label'],
        },
      },
    },
  };
}

test('多文档：两份文档的同名 $defs/node 各自保持文档归属，本地 # 引用不串文档', () => {
  const docs = twoNodeDocuments();
  // 入口文档用 anyOf 分别引用两份文档的同名片段。
  docs['gateway'] = {
    type: 'object',
    anyOf: [{ $ref: 'doc-a#/$defs/node' }, { $ref: 'doc-b#/$defs/node' }],
  };
  const schema = compileDocs(docs, 'gateway');

  // 满足 doc-a 的 node（value:integer）。
  assert.equal(validate(schema, { value: 1 }).valid, true);
  // 满足 doc-b 的 node（label:string）。
  assert.equal(validate(schema, { label: 'x' }).valid, true);

  // 两个 node 的约束都不满足：错误必须分别指向各自文档，
  // 证明同名片段没有被合并或相互覆盖。
  const bad = validate(schema, { value: 'not-int', label: 42 });
  assert.equal(bad.valid, false);
  const typeErrors = bad.valid ? [] : bad.errors.filter((e) => e.keyword === 'type');
  const byDoc = new Map(typeErrors.map((e) => [e.doc, e.schemaPath]));
  assert.equal(byDoc.get('doc-a'), 'doc-a#/$defs/node/properties/value/type');
  assert.equal(byDoc.get('doc-b'), 'doc-b#/$defs/node/properties/label/type');

  // 文档内的本地 '#' 引用始终按当前文档解析：doc-a 内的 $ref 命中自己的 node。
  const docs2 = twoNodeDocuments();
  docs2['doc-a'] = {
    $defs: { node: { type: 'object', properties: { value: { type: 'integer' } } } },
    $ref: '#/$defs/node',
  };
  const local = compileDocs(docs2, 'doc-a');
  const localBad = validate(local, { value: 'nope' });
  assert.equal(localBad.valid, false);
  assert.equal(localBad.valid ? '' : localBad.errors[0].doc, 'doc-a');
  assert.match(localBad.valid ? '' : localBad.errors[0].schemaPath, /^doc-a#\/\$defs\/node/);
});

test('多文档：经 properties/items 下降的跨文档交叉递归按深度预算收敛', () => {
  const docs: Record<string, RawSchema> = {
    'doc-a': {
      $defs: {
        // doc-a 的 node 持有 child，下降到 doc-b 的同名 node。
        node: {
          type: 'object',
          properties: {
            value: { type: 'integer' },
            child: { $ref: 'doc-b#/$defs/node' },
          },
          required: ['value'],
        },
      },
    },
    'doc-b': {
      $defs: {
        // doc-b 的 node 持有 next，下降回 doc-a 的同名 node。
        node: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            next: { $ref: 'doc-a#/$defs/node' },
          },
          required: ['label'],
        },
      },
    },
    gateway: { $ref: 'doc-a#/$defs/node' },
  };
  const schema = compileDocs(docs, 'gateway');

  const validInstance = {
    value: 1,
    child: {
      label: 'L1',
      next: { value: 2, child: { label: 'L2' } },
    },
  };
  assert.equal(validate(schema, validInstance).valid, true);

  // doc-a 层缺 value：错误归属 doc-a。
  const badA = validate(schema, { child: { label: 'x' } });
  assert.equal(badA.valid, false);
  const errA = badA.valid ? null : badA.errors[0];
  assert.equal(errA?.doc, 'doc-a');
  assert.equal(errA?.keyword, 'required');
  assert.equal(errA?.schemaPath, 'doc-a#/$defs/node/required');

  // 深层 doc-b 层缺 label：实例路径保留下降轨迹，Schema 路径归属 doc-b。
  const badB = validate(schema, {
    value: 1,
    child: { next: { value: 3 } },
  });
  assert.equal(badB.valid, false);
  const errB = (badB.valid ? [] : badB.errors).find((e) => e.doc === 'doc-b');
  assert.ok(errB);
  assert.equal(errB!.instancePath, '/child');
  assert.equal(errB!.schemaPath, 'doc-b#/$defs/node/required');

  // 跨文档下降递归仍然受实例深度预算约束：构造 6 层交替（a/b/a/b/a/b）
  // 交叉嵌套实例，maxDepth=4 时在深层触发资源错误而非内容错误。
  let deep: unknown = { label: 'leaf' };
  for (let i = 5; i >= 1; i -= 1) {
    deep =
      i % 2 === 1
        ? { value: i, child: deep } // 奇数层为 doc-a 节点
        : { label: `L${i}`, next: deep }; // 偶数层为 doc-b 节点
  }
  const resource = validate(schema, deep, { maxDepth: 4 }) as Extract<
    ValidationResult,
    { kind: 'resource' }
  >;
  assert.equal(resource.valid, false);
  assert.equal(resource.kind, 'resource');
  assert.equal(resource.code, 'max-depth');
});

test('多文档：跨文档 $ref 成功分支汇集的已求值字段仍用于 unevaluatedProperties', () => {
  const docs: Record<string, RawSchema> = {
    'doc-a': {
      $defs: {
        branch: {
          type: 'object',
          properties: { a: { type: 'string' } },
          required: ['a'],
        },
      },
    },
    'doc-b': {
      $defs: {
        branch: {
          type: 'object',
          properties: { b: { type: 'number' } },
          required: ['b'],
        },
      },
    },
    gateway: {
      type: 'object',
      anyOf: [
        { $ref: 'doc-a#/$defs/branch' },
        { $ref: 'doc-b#/$defs/branch' },
      ],
      unevaluatedProperties: false,
    },
  };
  const schema = compileDocs(docs, 'gateway');

  // 两个跨文档分支分别成功，a 与 b 的求值记录合并后同时放行。
  assert.equal(validate(schema, { a: 'x', b: 1 }).valid, true);
  assert.equal(validate(schema, { a: 'x' }).valid, true);

  // 未被任何成功分支求值的 c 仍被外层 unevaluatedProperties 拦截，
  // 错误归属入口文档 gateway。
  const bad = validate(schema, { a: 'x', c: true });
  assert.equal(bad.valid, false);
  const unev = (bad.valid ? [] : bad.errors).find((e) => e.keyword === 'unevaluatedProperties');
  assert.ok(unev);
  assert.equal(unev!.doc, 'gateway');
  assert.equal(unev!.instancePath, '/c');
});

test('多文档：加载期拒绝跨文档的纯原地引用环', () => {
  const docs: Record<string, RawSchema> = {
    'doc-a': {
      $defs: { node: { allOf: [{ $ref: 'doc-b#/$defs/node' }] } },
    },
    'doc-b': {
      $defs: { node: { allOf: [{ $ref: 'doc-a#/$defs/node' }] } },
    },
    gateway: { $ref: 'doc-a#/$defs/node' },
  };
  const loaded = loadSchema({ documents: docs, entry: 'gateway' });
  assert.equal(loaded.ok, false);
  if (!loaded.ok) {
    assert.match(loaded.errors[0].message, /引用循环/);
    // 环上的节点错误指向其所属文档与文档内位置。
    assert.ok(['doc-a', 'doc-b'].includes(loaded.errors[0].doc));
    assert.equal(loaded.errors[0].schemaPath, '#/$defs/node');
  }

  // 经下降边构成的跨文档交叉递归不是原地环，加载通过。
  const descent: Record<string, RawSchema> = {
    'doc-a': {
      $defs: {
        node: {
          type: 'object',
          properties: { child: { $ref: 'doc-b#/$defs/node' } },
        },
      },
    },
    'doc-b': {
      $defs: {
        node: {
          type: 'object',
          properties: { next: { $ref: 'doc-a#/$defs/node' } },
        },
      },
    },
    gateway: { $ref: 'doc-a#/$defs/node' },
  };
  assert.equal(loadSchema({ documents: descent, entry: 'gateway' }).ok, true);

  // 其他文档中不可达的原地环不影响入口文档加载。
  const orphan: Record<string, RawSchema> = {
    gateway: { type: 'object', properties: { id: { type: 'integer' } } },
    'doc-isolated': {
      $defs: { loop: { anyOf: [{ type: 'string' }, { $ref: 'doc-isolated#/$defs/loop' }] } },
    },
  };
  const orphanLoaded = loadSchema({ documents: orphan, entry: 'gateway' });
  assert.equal(orphanLoaded.ok, true);
});

test('多文档：跨文档根引用（文档名#）解析到目标文档根', () => {
  const docs: Record<string, RawSchema> = {
    'doc-base': {
      type: 'object',
      properties: { id: { type: 'integer' } },
      required: ['id'],
    },
    gateway: {
      $ref: 'doc-base#',
      unevaluatedProperties: false,
    },
  };
  const schema = compileDocs(docs, 'gateway');
  assert.equal(validate(schema, { id: 7 }).valid, true);
  const bad = validate(schema, {});
  assert.equal(bad.valid, false);
  const err = bad.valid ? null : bad.errors[0];
  assert.equal(err?.doc, 'doc-base');
  assert.equal(err?.schemaPath, 'doc-base#/required');
});

test('多文档：跨文档布尔 Schema 引用携带目标文档归属', () => {
  const docs: Record<string, RawSchema> = {
    'doc-strict': { $defs: { deny: false } },
    gateway: {
      type: 'object',
      properties: { blocked: { $ref: 'doc-strict#/$defs/deny' } },
    },
  };
  const schema = compileDocs(docs, 'gateway');
  const result = validate(schema, { blocked: 1 });
  assert.equal(result.valid, false);
  const err = result.valid ? null : result.errors[0];
  assert.equal(err?.keyword, 'false-schema');
  assert.equal(err?.doc, 'doc-strict');
  assert.equal(err?.schemaPath, 'doc-strict#/$defs/deny');
});

test('多文档加载错误：未知文档、悬空指针、不支持的 URI 与入口名均被拒绝且带文档归属', () => {
  // 引用未提供的文档。
  const missing = loadSchema({
    documents: { gateway: { $ref: 'nope#/$defs/x' } },
    entry: 'gateway',
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.errors[0].doc, 'gateway');
    // 错误挂在含 $ref 关键字的节点上（该文档根），路径为文档内 pointer。
    assert.equal(missing.errors[0].schemaPath, '#');
  }

  // 文档存在但指针悬空。
  const dangling = loadSchema({
    documents: {
      'doc-a': { $defs: { node: true } },
      gateway: { $ref: 'doc-a#/$defs/missing' },
    },
    entry: 'gateway',
  });
  assert.equal(dangling.ok, false);

  // 不含 '#' 的外部 URI 仍不属于支持形态。
  const external = loadSchema({
    documents: { gateway: { $ref: 'https://example.com/schema.json' } },
    entry: 'gateway',
  });
  assert.equal(external.ok, false);
  if (!external.ok) {
    assert.match(external.errors[0].message, /文档名#/);
  }

  // 入口文档名不在集合中。
  const badEntry = loadSchema({
    documents: { gateway: { type: 'string' } },
    entry: 'not-there',
  });
  assert.equal(badEntry.ok, false);

  // 文档名包含 '#' 非法。
  const badName = loadSchema({
    documents: { 'a#b': { type: 'string' }, gateway: { type: 'string' } },
    entry: 'gateway',
  });
  assert.equal(badName.ok, false);
});
