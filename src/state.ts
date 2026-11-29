/**
 * 组合状态与 FIFO 通道操作。
 *
 * 关键约束：
 * - 发送仅在对应方向通道未满时可执行；
 * - 接收只检查输入通道的队首，队首不匹配即不可执行，不允许跳过或挑选；
 * - 本地动作不消耗任何通道；
 * - 状态归并以两个方向各自完整有序的报文序列为键，绝不只记录各类型数量
 *   （[x,y] 与 [y,x] 必须是两个不同状态，不能被错误合并）。
 */
import type {
  CompiledModel,
  CompositeState,
  Direction,
  EnabledStep,
  MachineId,
  ProtocolModel,
  Transition,
} from './types.ts';

/** 机器的输出通道（发送进入的方向）。 */
export function outgoingOf(machine: MachineId): Direction {
  return machine === 'A' ? 'AtoB' : 'BtoA';
}

/** 机器的输入通道（接收读取队首的方向）。 */
export function incomingOf(machine: MachineId): Direction {
  return machine === 'A' ? 'BtoA' : 'AtoB';
}

export function initialState(model: ProtocolModel): CompositeState {
  return {
    stateA: model.A.initial,
    stateB: model.B.initial,
    AtoB: [],
    BtoA: [],
  };
}

export function cloneState(state: CompositeState): CompositeState {
  return {
    stateA: state.stateA,
    stateB: state.stateB,
    AtoB: state.AtoB.slice(),
    BtoA: state.BtoA.slice(),
  };
}

/**
 * 组合状态的规范化键：队列以有序数组入键，保留两方向报文顺序。
 * [x,y] 与 [y,x] 序列化结果不同，从而不会被错误归并。
 */
export function stateKey(state: CompositeState): string {
  return JSON.stringify([
    state.stateA,
    state.stateB,
    state.AtoB,
    state.BtoA,
  ]);
}

function stateOf(machine: MachineId, state: CompositeState): string {
  return machine === 'A' ? state.stateA : state.stateB;
}

/** 单个转移在当前组合状态下是否可执行；可执行时返回步描述，否则返回 null。 */
export function checkEnabled(
  compiled: CompiledModel,
  state: CompositeState,
  machine: MachineId,
  transition: Transition,
): EnabledStep | null {
  const model = compiled.model;
  switch (transition.kind) {
    case 'local':
      // 本地动作不消耗通道，始终可执行（前提是机器处于源状态）。
      return { machine, transition, channel: null };

    case 'send': {
      const direction = outgoingOf(machine);
      const queue = state[direction];
      if (queue.length >= model.capacity[direction]) {
        // 对应通道已满，发送不可执行（满通道阻塞，而非覆盖或报错丢弃）。
        return null;
      }
      return { machine, transition, channel: direction };
    }

    case 'recv': {
      const direction = incomingOf(machine);
      const queue = state[direction];
      // 只看队首：通道为空或队首类型不匹配都不可执行，绝不跳过队首。
      if (queue.length === 0 || queue[0] !== transition.message) {
        return null;
      }
      return { machine, transition, channel: direction };
    }
  }
}

/**
 * 枚举当前组合状态下双方全部可执行转移。
 * 全局按转移 ID 字典序排序（跨机器统一比较）——这保证 BFS 同层遇到的
 * 第一条失败轨迹就是同长下转移 ID 序列字典序最小者。
 */
export function enabledSteps(
  compiled: CompiledModel,
  state: CompositeState,
): EnabledStep[] {
  const result: EnabledStep[] = [];
  const machines: MachineId[] = ['A', 'B'];
  for (const machine of machines) {
    const current = stateOf(machine, state);
    const candidates = compiled.transitionsByState[machine].get(current) ?? [];
    for (const transition of candidates) {
      const step = checkEnabled(compiled, state, machine, transition);
      if (step !== null) {
        result.push(step);
      }
    }
  }
  result.sort((left, right) =>
    left.transition.id < right.transition.id
      ? -1
      : left.transition.id > right.transition.id
        ? 1
        : 0,
  );
  return result;
}

/**
 * 应用一条可执行步，返回新的组合状态（输入不被修改）。
 */
export function applyStep(state: CompositeState, step: EnabledStep): CompositeState {
  const next = cloneState(state);
  const { machine, transition } = step;

  if (machine === 'A') {
    next.stateA = transition.to;
  } else {
    next.stateB = transition.to;
  }

  if (transition.kind === 'send' && step.channel !== null) {
    next[step.channel].push(transition.message as string);
  } else if (transition.kind === 'recv' && step.channel !== null) {
    // 仅消费队首；调用方已通过 checkEnabled 确认队首类型匹配。
    next[step.channel].shift();
  }
  // local：仅迁移本地状态，通道保持不变。

  return next;
}

export function isFinal(compiled: CompiledModel, state: CompositeState): boolean {
  const { A, B } = compiled.model;
  return A.finals.includes(state.stateA) && B.finals.includes(state.stateB);
}

export function queueTotals(state: CompositeState): number {
  return state.AtoB.length + state.BtoA.length;
}
