/**
 * 协议兼容验证模块测试套件（node:test，零外部依赖）。
 *
 * 覆盖：
 * - 题目原型：先发 x 再发 y vs 先等 y 再等 x 的 FIFO 死锁，且不得重排出虚假成功；
 * - 通道满阻塞、最短轨迹、同长转移 ID 字典序决胜、轨迹可逐步重放到坏状态；
 * - 正常协议 clean、尾报文错误、非确定选择、本地动作、循环协议；
 * - 状态归并保留两方向报文顺序（[x,y] 与 [y,x] 不得合并）；
 * - 预算耗尽返回 undecided + 可继续前沿，恢复核对模型身份，穷尽后才下 clean 结论；
 * - 模型校验、重放错误、检查点编解码。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, before, after } from 'node:test';
import {
  CheckpointFormatError,
  ModelValidationError,
  ReplayError,
  ResumeError,
  applyStep,
  assertTraceReaches,
  compileModel,
  decodeCheckpoint,
  enabledSteps,
  encodeCheckpoint,
  initialState,
  replayTrace,
  saveCheckpoint,
  loadCheckpoint,
  stateKey,
  verifyProtocol,
  type Checkpoint,
  type CompositeState,
  type ProtocolModel,
} from '../src/index.ts';

/** 题目原型：A 先发 x 再发 y；B 先等 y 再等 x（顺序相反）。 */
function xyModel(capacityAtoB: number): ProtocolModel {
  return {
    name: 'xy-order-mismatch',
    capacity: { AtoB: capacityAtoB, BtoA: 2 },
    A: {
      id: 'A',
      states: ['a0', 'a1', 'a2'],
      initial: 'a0',
      finals: ['a2'],
      transitions: [
        { id: 'Ax', from: 'a0', to: 'a1', kind: 'send', message: 'x' },
        { id: 'Ay', from: 'a1', to: 'a2', kind: 'send', message: 'y' },
      ],
    },
    B: {
      id: 'B',
      states: ['b0', 'b1', 'b2'],
      initial: 'b0',
      finals: ['b2'],
      transitions: [
        { id: 'BwaitY', from: 'b0', to: 'b1', kind: 'recv', message: 'y' },
        { id: 'BwaitX', from: 'b1', to: 'b2', kind: 'recv', message: 'x' },
      ],
    },
  };
}

/** 顺序正确的对照组：B 先等 x 再等 y。 */
function correctOrderModel(): ProtocolModel {
  const model = xyModel(2);
  model.B.transitions = [
    { id: 'BwaitX', from: 'b0', to: 'b1', kind: 'recv', message: 'x' },
    { id: 'BwaitY', from: 'b1', to: 'b2', kind: 'recv', message: 'y' },
  ];
  return model;
}

/** 尾报文模型：B 可不经消费直接本地收尾，把 x 留在通道里。 */
function trailingModel(): ProtocolModel {
  return {
    name: 'trailing-message',
    capacity: { AtoB: 2, BtoA: 2 },
    A: {
      id: 'A',
      states: ['a0', 'a1'],
      initial: 'a0',
      finals: ['a1'],
      transitions: [
        { id: 'Ax', from: 'a0', to: 'a1', kind: 'send', message: 'x' },
      ],
    },
    B: {
      id: 'B',
      states: ['b0', 'b1', 'b2'],
      initial: 'b0',
      finals: ['b1', 'b2'],
      transitions: [
        { id: 'Bl', from: 'b0', to: 'b1', kind: 'local' },
        { id: 'Br', from: 'b0', to: 'b2', kind: 'recv', message: 'x' },
      ],
    },
  };
}

/** 同长死路决胜模型：A 在初态有三个选择，其中两个一步即死锁。 */
function tieBreakModel(): ProtocolModel {
  return {
    name: 'tie-break',
    capacity: { AtoB: 2, BtoA: 2 },
    A: {
      id: 'A',
      states: ['a0', 'a1', 'a2', 'a3'],
      initial: 'a0',
      finals: ['a1'],
      transitions: [
        { id: 'A1', from: 'a0', to: 'a3', kind: 'local' }, // a3 非终态、无出路 → 死锁
        { id: 'A9', from: 'a0', to: 'a1', kind: 'local' }, // 正常收尾
        { id: 'Aa', from: 'a0', to: 'a2', kind: 'send', message: 'z' }, // a2 卡死 → 死锁
      ],
    },
    B: {
      id: 'B',
      states: ['b0'],
      initial: 'b0',
      finals: ['b0'],
      transitions: [],
    },
  };
}

/** 可正常结束的循环协议：go 可任意循环，last 是终止标记。 */
function cyclicCleanModel(): ProtocolModel {
  return {
    name: 'cyclic-clean',
    capacity: { AtoB: 2, BtoA: 2 },
    A: {
      id: 'A',
      states: ['a0', 'a1', 'a2'],
      initial: 'a0',
      finals: ['a2'],
      transitions: [
        { id: 'Ago0', from: 'a0', to: 'a1', kind: 'send', message: 'go' },
        { id: 'Ago1', from: 'a1', to: 'a1', kind: 'send', message: 'go' },
        { id: 'Alast', from: 'a1', to: 'a2', kind: 'send', message: 'last' },
      ],
    },
    B: {
      id: 'B',
      states: ['b0', 'b1', 'b2'],
      initial: 'b0',
      finals: ['b2'],
      transitions: [
        { id: 'Bgo0', from: 'b0', to: 'b1', kind: 'recv', message: 'go' },
        { id: 'Bgo1', from: 'b1', to: 'b1', kind: 'recv', message: 'go' },
        { id: 'Blast', from: 'b1', to: 'b2', kind: 'recv', message: 'last' },
      ],
    },
  };
}

/** 带不可协调退出的循环协议：A 可单方面本地退出，B 却还在等报文 → 死锁。 */
function cyclicDeadlockModel(): ProtocolModel {
  return {
    name: 'cyclic-deadlock',
    capacity: { AtoB: 2, BtoA: 2 },
    A: {
      id: 'A',
      states: ['a0', 'a1', 'a2'],
      initial: 'a0',
      finals: ['a2'],
      transitions: [
        { id: 'Ago0', from: 'a0', to: 'a1', kind: 'send', message: 'go' },
        { id: 'Ago1', from: 'a1', to: 'a1', kind: 'send', message: 'go' },
        { id: 'Aquit', from: 'a1', to: 'a2', kind: 'local' },
      ],
    },
    B: {
      id: 'B',
      states: ['b0', 'b1', 'b2'],
      initial: 'b0',
      finals: ['b2'],
      transitions: [
        { id: 'Bgo0', from: 'b0', to: 'b1', kind: 'recv', message: 'go' },
        { id: 'Bgo1', from: 'b1', to: 'b1', kind: 'recv', message: 'go' },
        { id: 'Bdone', from: 'b1', to: 'b2', kind: 'recv', message: 'done' },
      ],
    },
  };
}

describe('FIFO 错序死锁（题目原型）', () => {
  it('容量 2：报文明明都在通道里，但队首不匹配，必须判死锁而非虚假成功', () => {
    const model = xyModel(2);
    const result = verifyProtocol(model);

    assert.equal(result.status, 'deadlock');
    assert.deepEqual(result.trace, ['Ax', 'Ay']);
    assert.ok(result.badState !== null);
    assert.equal(result.badState.stateA, 'a2');
    assert.equal(result.badState.stateB, 'b0');
    // FIFO 顺序必须保留：x 在队首，y 排在后面。
    assert.deepEqual(result.badState.AtoB, ['x', 'y']);
    assert.deepEqual(result.badState.BtoA, []);
    assert.equal(result.checkpoint, null);
  });

  it('坏状态下 B 没有任何可执行转移：不能跳过队首 x 去消费 y', () => {
    const model = xyModel(2);
    const compiled = compileModel(model);
    const replayed = replayTrace(model, ['Ax', 'Ay']);
    const badState = replayed[replayed.length - 1]!.after;
    assert.deepEqual(badState.AtoB, ['x', 'y']);
    assert.deepEqual(enabledSteps(compiled, badState), []);
  });

  it('容量 1：发出 x 后通道满，Ay 发送被阻塞，最短死锁轨迹只有 Ax', () => {
    const model = xyModel(1);
    const result = verifyProtocol(model);
    assert.equal(result.status, 'deadlock');
    assert.deepEqual(result.trace, ['Ax']);

    // 直接核对满通道下发送不可执行、接收同样不可执行。
    const compiled = compileModel(model);
    const state = applyStep(initialState(model), {
      machine: 'A',
      transition: compiled.model.A.transitions[0]!,
      channel: 'AtoB',
    });
    assert.deepEqual(state.AtoB, ['x']);
    const steps = enabledSteps(compiled, state);
    assert.equal(steps.some((step) => step.transition.id === 'Ay'), false);
    assert.equal(steps.some((step) => step.transition.id === 'BwaitY'), false);
  });

  it('失败轨迹可逐步重放，且终点与报告的坏状态完全一致', () => {
    const model = xyModel(2);
    const result = verifyProtocol(model);
    const steps = assertTraceReaches(model, result.trace, result.badState!);
    assert.equal(steps.length, 2);
    assert.deepEqual(steps.map((step) => step.transitionId), ['Ax', 'Ay']);
    assert.deepEqual(steps[0]!.before.AtoB, []);
    assert.deepEqual(steps[0]!.after.AtoB, ['x']);
    assert.deepEqual(steps[1]!.after.AtoB, ['x', 'y']);
  });
});

describe('正常协议与尾报文', () => {
  it('接收顺序正确时穷尽搜索后判 clean，前沿耗尽', () => {
    const model = correctOrderModel();
    const result = verifyProtocol(model);
    assert.equal(result.status, 'clean');
    assert.deepEqual(result.trace, []);
    assert.equal(result.stats.frontierRemaining, 0);
    assert.equal(result.checkpoint, null);
    assert.ok(result.stats.visitedStates > 0);
  });

  it('双方终结但通道仍有报文判 trailing_message，且轨迹可重放到该状态', () => {
    const model = trailingModel();
    const result = verifyProtocol(model);
    assert.equal(result.status, 'trailing_message');
    assert.deepEqual(result.trace, ['Ax', 'Bl']);
    assert.ok(result.badState !== null);
    assert.deepEqual(result.badState.AtoB, ['x']);
    assertTraceReaches(model, result.trace, result.badState);

    // 另一条分支（消费 x 后收尾）是干净的，说明搜索确实探索了非确定选择。
    const cleanSteps = replayTrace(model, ['Ax', 'Br']);
    const end = cleanSteps[cleanSteps.length - 1]!.after;
    assert.deepEqual(end.AtoB, []);
  });
});

describe('非确定选择、本地动作与同长决胜', () => {
  it('同长死锁按转移 ID 字典序取最小序列，安全路径不能掩盖死锁', () => {
    const model = tieBreakModel();
    const result = verifyProtocol(model);
    assert.equal(result.status, 'deadlock');
    assert.deepEqual(result.trace, ['A1']);
    assert.ok(result.badState !== null);
    assert.equal(result.badState.stateA, 'a3');
  });

  it('本地动作不消耗通道：A9 收尾后队列保持为空且双方在终态', () => {
    const model = tieBreakModel();
    const steps = replayTrace(model, ['A9']);
    const end = steps[0]!.after;
    assert.deepEqual(end.AtoB, []);
    assert.deepEqual(end.BtoA, []);
    const compiled = compileModel(model);
    assert.equal(enabledSteps(compiled, end).length, 0);
  });

  it('决胜按转移 ID 全局字典序（跨机器）：B 的 ID 更小时同长死锁选 B 的轨迹', () => {
    // 双方只有发送没有接收，发送目标是非终态的无出路状态；两条单方向通道
    // 容量均为 1，深度 2 时两条通道各被填满，双方再无可执行转移 → 死锁。
    // 同一深度下 B 的 aB 字典序小于 A 的 zA，因此最短死锁轨迹以 aB 开头，
    // 验证决胜是跨机器按转移 ID 全局排序，而不是固定先 A 后 B。
    const model: ProtocolModel = {
      name: 'cross-machine-tie',
      capacity: { AtoB: 1, BtoA: 1 },
      A: {
        id: 'A',
        states: ['a0', 'aStuck', 'aFinal'],
        initial: 'a0',
        finals: ['aFinal'],
        transitions: [
          { id: 'zA', from: 'a0', to: 'aStuck', kind: 'send', message: 'm' },
        ],
      },
      B: {
        id: 'B',
        states: ['b0', 'bStuck', 'bFinal'],
        initial: 'b0',
        finals: ['bFinal'],
        transitions: [
          { id: 'aB', from: 'b0', to: 'bStuck', kind: 'send', message: 'n' },
        ],
      },
    };
    const result = verifyProtocol(model);
    assert.equal(result.status, 'deadlock');
    assert.deepEqual(result.trace, ['aB', 'zA']);
    assert.equal(result.badState!.stateA, 'aStuck');
    assert.equal(result.badState!.stateB, 'bStuck');
    assert.deepEqual(result.badState!.AtoB, ['m']);
    assert.deepEqual(result.badState!.BtoA, ['n']);

    // 对照：若把 B 的 ID 改成大于 zA，则最短轨迹改为先 A 后 B。
    const reordered: ProtocolModel = structuredClone(model);
    reordered.B.transitions[0]!.id = 'zB';
    const result2 = verifyProtocol(reordered);
    assert.equal(result2.status, 'deadlock');
    assert.deepEqual(result2.trace, ['zA', 'zB']);
  });
});

describe('循环协议', () => {
  it('带终止标记的循环协议可正常结束搜索并判 clean（状态归并使循环终止）', () => {
    const model = cyclicCleanModel();
    const result = verifyProtocol(model);
    assert.equal(result.status, 'clean');
    // 存在自环且被访问到：visited 数大于“无循环”的朴素状态数。
    assert.ok(result.stats.visitedStates >= 6);
    assert.equal(result.stats.frontierRemaining, 0);
  });

  it('不可协调退出的循环协议仍能找到死锁，重放终点双方确无可执行转移', () => {
    const model = cyclicDeadlockModel();
    const result = verifyProtocol(model);
    assert.equal(result.status, 'deadlock');
    assert.ok(result.trace.length > 0);
    const compiled = compileModel(model);
    const replayed = replayTrace(model, result.trace);
    const end = replayed[replayed.length - 1]!.after;
    assert.deepEqual(enabledSteps(compiled, end), []);
  });
});

describe('状态归并必须保留报文顺序', () => {
  it('stateKey 区分 [x,y] 与 [y,x]，不能只记各类型数量', () => {
    const base: CompositeState = {
      stateA: 'a',
      stateB: 'b',
      AtoB: ['x', 'y'],
      BtoA: [],
    };
    const swapped: CompositeState = { ...base, AtoB: ['y', 'x'] };
    assert.notEqual(stateKey(base), stateKey(swapped));

    // 另一方向的顺序同样入键。
    const otherDirection: CompositeState = { ...base, AtoB: [], BtoA: ['x', 'y'] };
    assert.notEqual(stateKey(base), stateKey(otherDirection));
  });

  it('整个验证过程中 xy 错序状态作为独立状态被访问并导向死锁', () => {
    const model = xyModel(2);
    const result = verifyProtocol(model);
    assert.equal(result.status, 'deadlock');
    assert.deepEqual(result.badState!.AtoB, ['x', 'y']);
    // 若错误地按类型数量归并，BwaitY 会被“虚假放行”；这里死锁本身即反证。
  });
});

describe('预算耗尽与可继续前沿', () => {
  it('预算耗尽返回 undecided + 检查点，逐次恢复后结论与一次性运行一致', () => {
    const model = cyclicCleanModel();
    const oneShot = verifyProtocol(model);
    assert.equal(oneShot.status, 'clean');

    let result = verifyProtocol(model, { budget: 1 });
    let chunks = 0;
    while (result.status === 'undecided') {
      chunks += 1;
      assert.ok(result.checkpoint !== null);
      assert.equal(result.checkpoint.modelIdentity, compileModel(model).identity);
      assert.ok(result.checkpoint.frontier.length > 0);
      // 未定结论绝不允许伪装成无错误。
      assert.notEqual(result.status, 'clean');
      result = verifyProtocol(model, { budget: 1, resumeFrom: result.checkpoint });
    }
    assert.ok(chunks >= 2, '该模型应当经历多次预算切片');
    assert.equal(result.status, 'clean');
    assert.equal(result.stats.expandedStates, oneShot.stats.expandedStates);
    assert.equal(result.stats.visitedStates, oneShot.stats.visitedStates);
    assert.equal(result.stats.frontierRemaining, 0);
  });

  it('恢复时模型身份不匹配（容量被改）必须拒绝', () => {
    const model = cyclicCleanModel();
    const first = verifyProtocol(model, { budget: 1 });
    assert.equal(first.status, 'undecided');

    const modified = cyclicCleanModel();
    modified.capacity = { AtoB: 9, BtoA: 9 };
    assert.throws(
      () => verifyProtocol(modified, { budget: 1, resumeFrom: first.checkpoint! }),
      (error: unknown) => error instanceof ResumeError,
    );
  });

  it('伪造身份指纹的检查点同样被拒绝', () => {
    const model = cyclicCleanModel();
    const first = verifyProtocol(model, { budget: 1 });
    const forged: Checkpoint = {
      ...first.checkpoint!,
      modelIdentity: 'deadbeef'.repeat(8),
    };
    assert.throws(
      () => verifyProtocol(model, { resumeFrom: forged }),
      (error: unknown) => error instanceof ResumeError,
    );
  });

  it('死锁模型在预算切片恢复后仍得到相同的最短轨迹与坏状态', () => {
    const model = xyModel(2);
    const oneShot = verifyProtocol(model);

    let result = verifyProtocol(model, { budget: 1 });
    while (result.status === 'undecided') {
      result = verifyProtocol(model, { budget: 1, resumeFrom: result.checkpoint });
    }
    assert.equal(result.status, 'deadlock');
    assert.deepEqual(result.trace, oneShot.trace);
    assert.deepEqual(result.badState, oneShot.badState);
  });
});

describe('模型校验', () => {
  it('终态存在后续转移时拒绝建模', () => {
    const model = xyModel(2);
    model.A.transitions.push({ id: 'Abad', from: 'a2', to: 'a0', kind: 'local' });
    assert.throws(() => verifyProtocol(model), ModelValidationError);
  });

  it('转移引用未知状态、消息缺失、本地动作带消息均被拒绝', () => {
    const m1 = xyModel(2);
    m1.A.transitions[0]!.to = 'nope';
    assert.throws(() => compileModel(m1), ModelValidationError);

    const m2 = xyModel(2);
    m2.A.transitions[0] = { id: 'Ax', from: 'a0', to: 'a1', kind: 'send' };
    assert.throws(() => compileModel(m2), ModelValidationError);

    const m3 = xyModel(2);
    m3.A.transitions[0] = {
      id: 'Ax', from: 'a0', to: 'a1', kind: 'local', message: 'x',
    };
    assert.throws(() => compileModel(m3), ModelValidationError);
  });

  it('转移 ID 跨机器重复、非法容量被拒绝', () => {
    const model = xyModel(2);
    model.B.transitions[0]!.id = 'Ax';
    assert.throws(() => compileModel(model), ModelValidationError);

    const badCapacity = xyModel(0);
    assert.throws(() => compileModel(badCapacity), ModelValidationError);
  });

  it('非法 budget 取值被拒绝', () => {
    assert.throws(() => verifyProtocol(xyModel(2), { budget: 0 }), RangeError);
    assert.throws(() => verifyProtocol(xyModel(2), { budget: -3 }), RangeError);
  });
});

describe('轨迹重放错误', () => {
  it('未知转移 ID 与当前状态不可执行的轨迹都抛 ReplayError', () => {
    const model = xyModel(2);
    assert.throws(() => replayTrace(model, ['Nope']), ReplayError);
    // Ay 要求 A 处于 a1，初态 a0 下不可执行。
    assert.throws(() => replayTrace(model, ['Ay']), ReplayError);
    // BwaitY 在队首为 x 时不可执行。
    assert.throws(() => replayTrace(model, ['Ax', 'BwaitY']), ReplayError);
  });
});

describe('检查点持久化', () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'cfsm-checkpoint-'));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('检查点可写入文件并原样读回，坏 JSON 报格式错误', () => {
    const model = cyclicCleanModel();
    const result = verifyProtocol(model, { budget: 1 });
    const path = join(dir, 'checkpoint.json');
    saveCheckpoint(path, result.checkpoint!);
    const loaded = loadCheckpoint(path);
    assert.equal(loaded.modelIdentity, result.checkpoint!.modelIdentity);
    assert.deepEqual(loaded.frontier, result.checkpoint!.frontier);

    // 编解码的纯函数往返。
    assert.deepEqual(decodeCheckpoint(encodeCheckpoint(result.checkpoint!)),
      result.checkpoint);

    const badPath = join(dir, 'bad.json');
    writeFileSync(badPath, '{not json', 'utf8');
    assert.throws(() => loadCheckpoint(badPath), CheckpointFormatError);
  });

  it('工作区内的临时文件仅用于本测试并被清理（读回内容留痕）', () => {
    const path = join(dir, 'checkpoint.json');
    const text = readFileSync(path, 'utf8');
    assert.ok(text.includes('"modelIdentity"'));
  });
});
