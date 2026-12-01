import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { validateSpec, resolvePriorityOrder, RolloutValidationError } from '../src/index.js';
import { headlineSpec } from '../test-support/fixtures.js';

describe('spec 校验与优先顺序', () => {
  test('合法规格通过校验并建立组/成员索引', () => {
    const normalized = validateSpec(headlineSpec);
    assert.equal(normalized.instances.length, 6);
    assert.deepEqual([...normalized.groupsOf.get('x')], ['rg-a', 'rg-b']);
    assert.deepEqual([...normalized.membersOf.get('rg-a')], ['a1', 'a2', 'a3', 'x']);
    assert.deepEqual(normalized.order, ['a1', 'a2', 'x', 'b1', 'a3', 'b2']);
  });

  test('priorityOrder 决定择取顺序，与 instances 数组顺序无关', () => {
    const spec = {
      priorityOrder: ['c', 'a', 'b'],
      instances: [
        { id: 'a', groups: ['g'] },
        { id: 'b', groups: ['g'] },
        { id: 'c', groups: ['g'] },
      ],
      groups: { g: { minReady: 0, maxParallel: 3 } },
    };
    assert.deepEqual(resolvePriorityOrder(spec), ['c', 'a', 'b']);
  });

  test('没有 priorityOrder 时按 instance.priority 再按数组顺序', () => {
    const spec = {
      instances: [
        { id: 'z', groups: ['g'], priority: 5 },
        { id: 'a', groups: ['g'], priority: 1 },
        { id: 'm', groups: ['g'] },
      ],
      groups: { g: { minReady: 0, maxParallel: 3 } },
    };
    // priority: a=1, z=5, m 未指定 -> 以数组下标 2 作为键
    assert.deepEqual(resolvePriorityOrder(spec), ['a', 'm', 'z']);
  });

  test('priorityOrder 未列出的实例稳定排在显式顺序之后', () => {
    const spec = {
      priorityOrder: ['first'],
      instances: [
        { id: 'later1', groups: ['g'] },
        { id: 'first', groups: ['g'] },
        { id: 'later2', groups: ['g'] },
      ],
      groups: { g: { minReady: 0, maxParallel: 3 } },
    };
    assert.deepEqual(resolvePriorityOrder(spec), ['first', 'later1', 'later2']);
  });

  test('未知组引用、重复 id、非法阈值与未知 priority id 都抛出 RolloutValidationError', () => {
    const bad = [
      {
        name: '实例引用未定义组',
        spec: { instances: [{ id: 'a', groups: ['nope'] }], groups: { g: { minReady: 1, maxParallel: 1 } } },
        match: /未在 groups 中定义的冗余组: nope/,
      },
      {
        name: '重复实例 id',
        spec: {
          instances: [
            { id: 'a', groups: ['g'] },
            { id: 'a', groups: ['g'] },
          ],
          groups: { g: { minReady: 1, maxParallel: 1 } },
        },
        match: /实例 id 重复: a/,
      },
      {
        name: 'minReady 为负数',
        spec: { instances: [{ id: 'a', groups: ['g'] }], groups: { g: { minReady: -1, maxParallel: 1 } } },
        match: /minReady 必须是非负整数/,
      },
      {
        name: 'maxParallel 为 0',
        spec: { instances: [{ id: 'a', groups: ['g'] }], groups: { g: { minReady: 0, maxParallel: 0 } } },
        match: /maxParallel 必须是正整数/,
      },
      {
        name: 'priorityOrder 引用未知实例',
        spec: {
          priorityOrder: ['ghost'],
          instances: [{ id: 'a', groups: ['g'] }],
          groups: { g: { minReady: 0, maxParallel: 1 } },
        },
        match: /priorityOrder 引用了不存在的实例: ghost/,
      },
      {
        name: '实例 groups 为空',
        spec: { instances: [{ id: 'a', groups: [] }], groups: { g: { minReady: 0, maxParallel: 1 } } },
        match: /groups 必须是非空字符串数组/,
      },
    ];

    for (const caseItem of bad) {
      assert.throws(
        () => validateSpec(caseItem.spec),
        (err) => {
          assert.ok(err instanceof RolloutValidationError, `${caseItem.name}: 应为 RolloutValidationError`);
          assert.equal(err.code, 'INVALID_SPEC');
          assert.match(err.message, caseItem.match, `${caseItem.name}: 错误信息应匹配 ${caseItem.match}`);
          return true;
        },
        caseItem.name,
      );
    }
  });

  test('一次校验聚合所有结构问题而不是只报第一个', () => {
    const spec = {
      instances: [{ id: 'a', groups: ['missing'] }, { id: 'a', groups: [] }],
      groups: { g: { minReady: -2, maxParallel: 0 } },
      priorityOrder: ['ghost', 'a'],
    };
    assert.throws(() => validateSpec(spec), (err) => {
      assert.ok(err.details.errors.length >= 4, `应聚合多个问题，实际: ${err.details.errors?.length}`);
      return true;
    });
  });
});
