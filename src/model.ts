/**
 * 模型校验与规范化：检查输入合法性，强制“终态不得有后续转移”，
 * 并生成模型身份指纹（恢复搜索时用于核对模型身份）。
 */
import { createHash } from 'node:crypto';
import type {
  CompiledModel,
  Machine,
  MachineId,
  ProtocolModel,
  Transition,
} from './types.ts';

export class ModelValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelValidationError';
  }
}

/** 规范化序列化：对象键排序，保证语义相同的模型得到相同字符串。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`;
}

/** 计算模型身份指纹（覆盖两台机器与两方向容量等全部输入）。 */
export function modelIdentity(model: ProtocolModel): string {
  const canonical = stableStringify({
    name: model.name ?? null,
    A: model.A,
    B: model.B,
    capacity: model.capacity,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new ModelValidationError(message);
  }
}

function validateMachine(machine: Machine, expectedId: MachineId): void {
  assert(machine.id === expectedId, `机器 ${expectedId} 的 id 字段必须为 "${expectedId}"`);
  assert(Array.isArray(machine.states) && machine.states.length > 0,
    `机器 ${expectedId} 必须至少有一个状态`);

  const stateSet = new Set<string>();
  for (const state of machine.states) {
    assert(typeof state === 'string' && state.length > 0,
      `机器 ${expectedId} 的状态名必须是非空字符串`);
    assert(!stateSet.has(state), `机器 ${expectedId} 存在重复状态: ${state}`);
    stateSet.add(state);
  }

  assert(stateSet.has(machine.initial),
    `机器 ${expectedId} 的初态 "${machine.initial}" 不在状态集合中`);
  assert(Array.isArray(machine.finals) && machine.finals.length > 0,
    `机器 ${expectedId} 必须至少声明一个终态`);

  const finalSet = new Set<string>();
  for (const finalState of machine.finals) {
    assert(stateSet.has(finalState),
      `机器 ${expectedId} 的终态 "${finalState}" 不在状态集合中`);
    assert(!finalSet.has(finalState),
      `机器 ${expectedId} 的终态 "${finalState}" 重复声明`);
    finalSet.add(finalState);
  }

  const idSet = new Set<string>();
  for (const transition of machine.transitions) {
    validateTransition(transition, machine, stateSet, finalSet, idSet, expectedId);
    idSet.add(transition.id);
  }
}

function validateTransition(
  transition: Transition,
  machine: Machine,
  stateSet: Set<string>,
  finalSet: Set<string>,
  idSet: Set<string>,
  machineId: MachineId,
): void {
  assert(transition && typeof transition === 'object',
    `机器 ${machineId} 存在非法转移`);
  assert(typeof transition.id === 'string' && transition.id.length > 0,
    `机器 ${machineId} 的转移 id 必须是非空字符串`);
  assert(!idSet.has(transition.id),
    `转移 id 全局重复: ${transition.id}（机器 ${machineId}）`);
  assert(stateSet.has(transition.from),
    `转移 ${transition.id} 的源状态 "${transition.from}" 不存在`);
  assert(stateSet.has(transition.to),
    `转移 ${transition.id} 的目标状态 "${transition.to}" 不存在`);

  // 终态不得有后续转移。
  assert(!finalSet.has(transition.from),
    `终态 "${transition.from}" 不得存在后续转移: ${transition.id}`);

  switch (transition.kind) {
    case 'send':
    case 'recv':
      assert(typeof transition.message === 'string' && transition.message.length > 0,
        `转移 ${transition.id} 是 ${transition.kind}，必须声明非空 message`);
      break;
    case 'local':
      assert(transition.message === undefined,
        `本地动作转移 ${transition.id} 不得携带 message`);
      break;
    default:
      assert(false,
        `转移 ${transition.id} 的 kind 非法（只允许 send/recv/local）: ${String(transition.kind)}`);
  }
}

/** 校验整个模型并编译为带邻接表的运行时结构。 */
export function compileModel(model: ProtocolModel): CompiledModel {
  assert(model && typeof model === 'object', '模型必须是对象');
  assert(model.A && model.B, '模型必须同时包含机器 A 与机器 B');

  const capacityAtoB = model.capacity?.AtoB;
  const capacityBtoA = model.capacity?.BtoA;
  assert(Number.isInteger(capacityAtoB) && capacityAtoB > 0,
    '通道容量 capacity.AtoB 必须是正整数');
  assert(Number.isInteger(capacityBtoA) && capacityBtoA > 0,
    '通道容量 capacity.BtoA 必须是正整数');

  validateMachine(model.A, 'A');
  validateMachine(model.B, 'B');

  // 跨机器的转移 ID 也必须全局唯一。
  const globalIds = new Set<string>();
  for (const machine of [model.A, model.B]) {
    for (const transition of machine.transitions) {
      assert(!globalIds.has(transition.id), `转移 id 全局重复: ${transition.id}`);
      globalIds.add(transition.id);
    }
  }

  const transitionsByState: Record<MachineId, Map<string, Transition[]>> = {
    A: buildAdjacency(model.A),
    B: buildAdjacency(model.B),
  };

  const transitionIndex = new Map<string, { machine: MachineId; transition: Transition }>();
  for (const machine of [model.A, model.B] as Machine[]) {
    for (const transition of machine.transitions) {
      transitionIndex.set(transition.id, { machine: machine.id, transition });
    }
  }

  return {
    model,
    identity: modelIdentity(model),
    transitionsByState,
    transitionIndex,
  };
}

function buildAdjacency(machine: Machine): Map<string, Transition[]> {
  const adjacency = new Map<string, Transition[]>();
  for (const state of machine.states) {
    adjacency.set(state, []);
  }
  for (const transition of machine.transitions) {
    adjacency.get(transition.from)!.push(transition);
  }
  // 按转移 ID 字典序排序，保证非确定选择的展开顺序确定。
  for (const list of adjacency.values()) {
    list.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  }
  return adjacency;
}
