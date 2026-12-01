import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  PHASE,
  createInitialState,
  markDispatched,
  applyReceipts,
  applyOperatorAction,
  RolloutValidationError,
} from '../src/index.js';
import { independentSpec } from '../test-support/fixtures.js';

describe('运行时状态迁移', () => {
  test('初始状态所有实例为 pending 且彼此独立（纯函数不共享）', () => {
    const s1 = createInitialState(independentSpec);
    const s2 = createInitialState(independentSpec);
    assert.deepEqual(Object.values(s1.phase), ['pending', 'pending', 'pending', 'pending']);
    assert.notEqual(s1.phase, s2.phase);
    assert.deepEqual(s1.receipts, []);
  });

  test('markDispatched 把整批迁移到 updating，且不修改原状态', () => {
    const initial = createInitialState(independentSpec);
    const dispatched = markDispatched(initial, ['a1', 'b1']);
    assert.equal(dispatched.phase.a1, PHASE.UPDATING);
    assert.equal(dispatched.phase.b1, PHASE.UPDATING);
    assert.equal(dispatched.phase.a2, PHASE.PENDING);
    assert.equal(initial.phase.a1, PHASE.PENDING, '原状态不应被修改');
  });

  test('部分回执只更新被确认的实例，未确认者保持 updating', () => {
    let state = createInitialState(independentSpec);
    state = markDispatched(state, ['a1', 'b1']);
    state = applyReceipts(state, [{ instanceId: 'a1', ok: true }]);
    assert.equal(state.phase.a1, PHASE.UPDATED);
    assert.equal(state.phase.b1, PHASE.UPDATING, 'b1 没有回执，应仍在途');
    assert.equal(state.receipts.length, 1);
  });

  test('失败回执进入 failed 并记录原因；后续成功回执可翻转为 updated', () => {
    let state = createInitialState(independentSpec);
    state = markDispatched(state, ['a1']);
    state = applyReceipts(state, [{ instanceId: 'a1', ok: false, error: 'disk full' }]);
    assert.equal(state.phase.a1, PHASE.FAILED);
    assert.equal(state.errors.a1, 'disk full');

    state = applyReceipts(state, [{ instanceId: 'a1', ok: true }]);
    assert.equal(state.phase.a1, PHASE.UPDATED);
    assert.ok(!('a1' in state.errors), '恢复后应清除失败原因');
  });

  test('回执引用未知实例或 ok 非布尔时抛出 RolloutValidationError', () => {
    const state = createInitialState(independentSpec);
    assert.throws(() => applyReceipts(state, [{ instanceId: 'ghost', ok: true }]), RolloutValidationError);
    assert.throws(() => applyReceipts(state, [{ instanceId: 'a1', ok: 'yes' }]), RolloutValidationError);
    assert.throws(() => applyReceipts(state, null), RolloutValidationError);
  });

  test('值班操作 requeue / mark-ready 正确迁移', () => {
    let state = createInitialState(independentSpec);
    state = markDispatched(state, ['a1']);
    state = applyReceipts(state, [{ instanceId: 'a1', ok: false, error: 'boom' }]);

    state = applyOperatorAction(state, { type: 'requeue', ids: ['a1'] });
    assert.equal(state.phase.a1, PHASE.PENDING);
    assert.ok(!('a1' in state.errors));

    state = applyOperatorAction(state, { type: 'mark-ready', ids: ['a2'] });
    assert.equal(state.phase.a2, PHASE.UPDATED);

    assert.throws(() => applyOperatorAction(state, { type: 'bogus', ids: ['a1'] }), RolloutValidationError);
    assert.throws(() => applyOperatorAction(state, { type: 'requeue', ids: ['ghost'] }), RolloutValidationError);
  });
});
