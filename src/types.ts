/**
 * 通信有限状态机（CFSM）协议兼容验证模块 —— 公共类型定义。
 *
 * 两台机器 A / B，各持有一个有限状态机，通过两条带容量上限的 FIFO
 * 通道通信：A→B 与 B→A。通道只保存有限消息类型，严格按入队顺序出队，
 * 接收方只能查看并消费队首（不能按类型挑选、不能跳过队首）。
 */

export type MachineId = 'A' | 'B';
export type Direction = 'AtoB' | 'BtoA';

/** 转移种类：发送有限类型消息 / 接收队首指定类型 / 本地动作。 */
export type TransitionKind = 'send' | 'recv' | 'local';

export interface Transition {
  /** 全模型唯一的转移 ID，最短轨迹同长时按该 ID 序列字典序决胜。 */
  id: string;
  from: string;
  to: string;
  kind: TransitionKind;
  /**
   * 仅当 kind 为 'send' / 'recv' 时必填：有限消息类型名。
   * 发送时入到本机器对端的通道；接收时要求本机器输入通道队首恰好是该类型。
   */
  message?: string;
}

export interface Machine {
  id: MachineId;
  states: string[];
  initial: string;
  /** 终态集合；终态不得存在任何后续转移（由模型校验强制）。 */
  finals: string[];
  transitions: Transition[];
}

export interface ProtocolModel {
  name?: string;
  A: Machine;
  B: Machine;
  /** 两个方向通道的容量（可容纳的最大报文条数），正整数。 */
  capacity: {
    AtoB: number;
    BtoA: number;
  };
}

/** 一条可执行的步：某台机器上的某个转移，外加解析后的通道方向。 */
export interface EnabledStep {
  machine: MachineId;
  transition: Transition;
  /** send 时为消息进入的通道；recv 时为消息离开的通道；local 时为 null。 */
  channel: Direction | null;
}

/** 组合状态：两台机器的当前状态 + 两个方向各自严格保序的报文队列。 */
export interface CompositeState {
  stateA: string;
  stateB: string;
  AtoB: string[];
  BtoA: string[];
}

/** 搜索前沿节点：组合状态 + 从初态到此的转移 ID 轨迹。 */
export interface FrontierNode {
  state: CompositeState;
  trace: string[];
}

export type CheckStatus = 'clean' | 'deadlock' | 'trailing_message' | 'undecided';

/** 轨迹中的一步重放记录，可逐步核对真实到达的坏状态。 */
export interface TraceStep {
  index: number;
  machine: MachineId;
  transitionId: string;
  kind: TransitionKind;
  message?: string;
  before: CompositeState;
  after: CompositeState;
}

export interface CheckStats {
  visitedStates: number;
  expandedStates: number;
  enqueuedStates: number;
  frontierRemaining: number;
  budgetUsed: number;
}

export interface CheckResult {
  status: CheckStatus;
  /** 失败时的最短转移 ID 轨迹（同长字典序最小）；clean/undecided 时为空数组。 */
  trace: string[];
  /** 失败时实际到达的坏组合状态；clean 时为初态穷尽后的终态快照（可能为 null）。 */
  badState: CompositeState | null;
  stats: CheckStats;
  /** undecided 时返回可继续的前沿；其余状态为 null。 */
  checkpoint: Checkpoint | null;
}

/** 可序列化/可恢复的搜索检查点。恢复时必须先核对模型身份。 */
export interface Checkpoint {
  version: 1;
  /** 模型身份指纹：对规范化后的模型输入取 SHA-256。 */
  modelIdentity: string;
  visited: string[];
  frontier: FrontierNode[];
  stats: CheckStats;
}

/** 编译后的模型：附带按状态分组的邻接表与身份指纹。 */
export interface CompiledModel {
  model: ProtocolModel;
  identity: string;
  /** transitionsByState[machineId][stateId] = 该状态出发的全部转移，按 id 字典序排列。 */
  transitionsByState: Record<MachineId, Map<string, Transition[]>>;
  transitionIndex: Map<string, { machine: MachineId; transition: Transition }>;
}
