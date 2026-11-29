/**
 * 穷尽搜索与判定核心。
 *
 * 搜索策略：对“组合状态 × 转移轨迹”做广度优先（BFS），配合已访问状态集合归并。
 * - BFS 保证首个命中的错误轨迹是最短交互轨迹；
 * - 每层按转移 ID 字典序展开（见 state.enabledSteps，跨机器全局排序），
 *   同层第一条失败轨迹即同长下转移 ID 序列字典序最小者，满足同长决胜规则；
 * - 状态归并键保留两方向完整有序队列（见 state.stateKey），循环协议可被
 *   正常终止搜索，且不会把 [x,y] / [y,x] 这类不同顺序错误合并；
 * - 预算按“扩展的组合状态数”计量；耗尽时返回 undecided 与可继续前沿，
 *   继续前强制核对模型身份指纹，只有真正穷尽后才给出 clean 结论。
 */
import { compileModel } from './model.ts';
import {
  applyStep,
  enabledSteps,
  initialState,
  isFinal,
  queueTotals,
  stateKey,
} from './state.ts';
import type {
  Checkpoint,
  CheckResult,
  CheckStats,
  CompiledModel,
  CompositeState,
  EnabledStep,
  FrontierNode,
  ProtocolModel,
  TraceStep,
} from './types.ts';

export class ResumeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResumeError';
  }
}

export class ReplayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayError';
  }
}

export interface VerifyOptions {
  /** 本次调用最多可扩展的组合状态数；正整数，默认 Infinity。 */
  budget?: number;
  /** 从上次 undecided 留下的检查点继续；模型身份不匹配会抛 ResumeError。 */
  resumeFrom?: Checkpoint;
}

const CHECKPOINT_VERSION = 1 as const;

function emptyStats(): CheckStats {
  return {
    visitedStates: 0,
    expandedStates: 0,
    enqueuedStates: 0,
    frontierRemaining: 0,
    budgetUsed: 0,
  };
}

function buildResult(
  status: CheckResult['status'],
  trace: string[],
  badState: CompositeState | null,
  visited: Set<string>,
  frontier: FrontierNode[],
  stats: CheckStats,
  budgetUsed: number,
  checkpoint: Checkpoint | null,
): CheckResult {
  const finalStats: CheckStats = {
    ...stats,
    visitedStates: visited.size,
    frontierRemaining: frontier.length,
    budgetUsed,
  };
  return { status, trace, badState, stats: finalStats, checkpoint };
}

function makeCheckpoint(
  compiled: CompiledModel,
  visited: Set<string>,
  frontier: FrontierNode[],
  stats: CheckStats,
): Checkpoint {
  return {
    version: CHECKPOINT_VERSION,
    modelIdentity: compiled.identity,
    visited: [...visited],
    frontier,
    stats: { ...stats },
  };
}

/**
 * 对协议模型执行兼容验证。
 *
 * 判定规则（按每个出队组合状态评估）：
 * 1. 双方均在终态且两通道为空 —— 正常结束；
 * 2. 双方均在终态但仍有报文 —— 尾报文错误（trailing_message）；
 * 3. 双方均无可执行转移且未正常结束 —— 死锁（deadlock）；
 * 4. 其余状态继续展开；全部可达状态穷尽且未发现 2/3 —— clean。
 */
export function verifyProtocol(
  model: ProtocolModel,
  options: VerifyOptions = {},
): CheckResult {
  const compiled = compileModel(model);
  const budget = options.budget ?? Infinity;
  if (budget !== Infinity && !(Number.isInteger(budget) && budget > 0)) {
    throw new RangeError('budget 必须是正整数或 Infinity');
  }

  const start = initialState(model);
  let visited: Set<string>;
  let frontier: FrontierNode[];
  let stats: CheckStats;
  let budgetUsed = 0;

  if (options.resumeFrom !== undefined) {
    const checkpoint = options.resumeFrom;
    if (checkpoint.version !== CHECKPOINT_VERSION) {
      throw new ResumeError(`不支持的检查点版本: ${String(checkpoint.version)}`);
    }
    // 继续时核对模型身份：任何机器/容量变更都会改变指纹。
    if (checkpoint.modelIdentity !== compiled.identity) {
      throw new ResumeError(
        '检查点的模型身份与当前模型不一致，拒绝继续搜索（请重新开始验证）',
      );
    }
    visited = new Set(checkpoint.visited);
    frontier = checkpoint.frontier.map((node) => ({
      state: cloneComposite(node.state),
      trace: node.trace.slice(),
    }));
    stats = { ...checkpoint.stats };
    budgetUsed = stats.budgetUsed;
  } else {
    visited = new Set<string>([stateKey(start)]);
    frontier = [{ state: start, trace: [] }];
    stats = emptyStats();
    stats.visitedStates = 1;
    stats.enqueuedStates = 1;
  }

  while (frontier.length > 0) {
    if (budgetUsed >= budget) {
      // 工作预算耗尽：返回未定结论与可继续前沿，绝不提前声称无错误。
      return buildResult(
        'undecided',
        [],
        null,
        visited,
        frontier,
        stats,
        budgetUsed,
        makeCheckpoint(compiled, visited, frontier, stats),
      );
    }

    const node = frontier.shift()!;
    const { state, trace } = node;
    budgetUsed += 1;
    stats.expandedStates += 1;

    // 规则 2：双方终结但通道仍有报文 —— 尾报文错误。
    if (isFinal(compiled, state) && queueTotals(state) > 0) {
      return buildResult('trailing_message', trace, state, visited, frontier, stats,
        budgetUsed, null);
    }

    const steps = enabledSteps(compiled, state);

    // 规则 3：双方均无可执行转移却未正常结束 —— 死锁。
    // （双方终结且无报文时无可执行转移属于正常结束，由下一个分支处理；
    //   双方终结但有报文已在上面判为尾报文错误。）
    if (steps.length === 0) {
      const normalEnd = isFinal(compiled, state) && queueTotals(state) === 0;
      if (!normalEnd) {
        return buildResult('deadlock', trace, state, visited, frontier, stats,
          budgetUsed, null);
      }
      // 正常结束的叶节点：该条路径搜索完毕，继续处理前沿其余路径。
      continue;
    }

    // 规则 4：展开全部非确定选择，顺序由 enabledSteps 保证（转移 ID 全局字典序）。
    for (const step of steps) {
      const nextState = applyStep(state, step);
      const nextTrace = [...trace, step.transition.id];
      const key = stateKey(nextState);
      if (visited.has(key)) {
        // 已访问组合状态直接归并：循环协议因此可终止；
        // 归并键含两方向完整有序队列，顺序差异不会被抹掉。
        continue;
      }
      visited.add(key);
      stats.enqueuedStates += 1;
      stats.visitedStates = visited.size;
      frontier.push({ state: nextState, trace: nextTrace });
    }
  }

  // 前沿穷尽：全部可达组合状态均已检查，未发现死锁或尾报文错误。
  return buildResult('clean', [], null, visited, frontier, stats, budgetUsed, null);
}

/**
 * 把一条转移 ID 轨迹从初态逐步重放，返回每一步前后的组合状态，
 * 可用于核对失败轨迹确实到达报告的坏状态。
 * 遇到未知转移 ID、源状态不符或该步在当前状态不可执行时抛 ReplayError。
 */
export function replayTrace(
  model: ProtocolModel | CompiledModel,
  trace: string[],
): TraceStep[] {
  const compiled = 'identity' in model ? model : compileModel(model);
  let current = initialState(compiled.model);
  const steps: TraceStep[] = [];

  trace.forEach((transitionId, index) => {
    const entry = compiled.transitionIndex.get(transitionId);
    if (entry === undefined) {
      throw new ReplayError(`轨迹第 ${index + 1} 步引用了未知转移 ID: ${transitionId}`);
    }
    const { machine, transition } = entry;
    const currentMachineState = machine === 'A' ? current.stateA : current.stateB;
    if (currentMachineState !== transition.from) {
      throw new ReplayError(
        `轨迹第 ${index + 1} 步（${transitionId}）的源状态不匹配：` +
          `机器 ${machine} 当前在 "${currentMachineState}"，转移要求 "${transition.from}"`,
      );
    }

    const enabled = enabledSteps(compiled, current).find(
      (step: EnabledStep) => step.transition.id === transitionId,
    );
    if (enabled === undefined) {
      throw new ReplayError(
        `轨迹第 ${index + 1} 步（${transitionId}）在当前组合状态下不可执行` +
          '（通道满 / 队首不匹配 / 通道为空）',
      );
    }

    const before = cloneComposite(current);
    current = applyStep(current, enabled);
    steps.push({
      index,
      machine,
      transitionId,
      kind: transition.kind,
      message: transition.message,
      before,
      after: cloneComposite(current),
    });
  });

  return steps;
}

/** 便捷断言：重放轨迹并核对最终组合状态与期望状态一致。 */
export function assertTraceReaches(
  model: ProtocolModel | CompiledModel,
  trace: string[],
  expected: CompositeState,
): TraceStep[] {
  const replayed = replayTrace(model, trace);
  const finalState = replayed.length === 0
    ? initialState('identity' in model ? model.model : model)
    : replayed[replayed.length - 1]!.after;
  if (stateKey(finalState) !== stateKey(expected)) {
    throw new ReplayError(
      `重放终点与期望状态不符：实际 ${stateKey(finalState)}，期望 ${stateKey(expected)}`,
    );
  }
  return replayed;
}

function cloneComposite(state: CompositeState): CompositeState {
  return {
    stateA: state.stateA,
    stateB: state.stateB,
    AtoB: state.AtoB.slice(),
    BtoA: state.BtoA.slice(),
  };
}
