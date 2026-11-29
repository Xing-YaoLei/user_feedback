// 类型定义：Schema 描述、构造计划、分析结果。
// 全程使用 bigint 保存尺寸，避免大重复数下的精度丢失。

export type ScalarKind = "bool" | "uint64" | "sint64" | "string" | "bytes";

/** 标量字段（必填或可选） */
export interface ScalarField {
  kind: "scalar";
  name: string;
  number: number;
  scalar: ScalarKind;
  required: boolean;
  /** string：最大 UTF-8 字节数；bytes：最大字节数；其它类型忽略 */
  maxBytes?: number;
}

/** 记录（message）类型的单值字段（必填或可选） */
export interface MessageField {
  kind: "message";
  name: string;
  number: number;
  record: string;
  required: boolean;
}

/** 重复字段（带最大数量；0 表示合法但永远不写出）。数量可为 bigint 以表达极大上界 */
export interface RepeatedField {
  kind: "repeated";
  name: string;
  number: number;
  element: ScalarKind | "message";
  /** element 为 message 时指向记录名，否则为 undefined */
  record?: string;
  maxCount: number | bigint;
  /** string：每个元素的最大 UTF-8 字节数；bytes：每个元素的最大字节数 */
  maxBytes?: number;
}

/** oneof：可缺省，最多选一项；容器本身不占字段编号，编号属于各选项 */
export interface OneofField {
  kind: "oneof";
  name: string;
  options: OneofOption[];
}

export interface OneofOption {
  name: string;
  number: number;
  type: ScalarKind | "message";
  record?: string;
  maxBytes?: number;
}

export type Field = ScalarField | MessageField | RepeatedField | OneofField;

export interface RecordDef {
  name: string;
  fields: Field[];
}

export interface Schema {
  records: RecordDef[];
  root: string;
}

// ---------------------------------------------------------------------------
// 构造计划：紧凑、可复验。大数量以 repeat 表示而不实际展开。
// ---------------------------------------------------------------------------

export type ScalarPlanValue =
  | { kind: "uint64"; value: bigint }
  | { kind: "sint64"; value: bigint } // 有符号原值，zigzag 由编码层处理
  | { kind: "bool"; value: boolean }
  | { kind: "string"; maxBytes: number; content: string }
  | { kind: "bytes"; maxBytes: number; content: Uint8Array };

export interface RecordPlan {
  kind: "record";
  record: string;
  assignments: FieldAssignment[];
  /** 该实例自身（不含外层包装）的规范编码字节数，由分析器精确填入 */
  bytes: bigint;
  /** 从根实例到该实例（含自身）的记录嵌套层数 */
  nestingDepth: number;
}

export interface FieldAssignment {
  field: string;
  number: number;
  value: ValuePlan;
}

export type ValuePlan =
  | ScalarPlanValue
  | RecordPlan
  /** 空 oneof（未选中任何选项） */
  | { kind: "oneof-empty" }
  | {
      kind: "repeated";
      element: ScalarKind | "message";
      packed: boolean;
      /** 元素数量（可极大，不实际展开）；为 0 时该赋值不出现在线上 */
      count: bigint;
      /** 标量重复：规范的单个元素值（所有元素取同一最大形态） */
      item?: ScalarPlanValue;
      /** 记录重复：单条记录构造计划（每条重复一次），或为空数组表示 count=0 */
      itemPlan?: RecordPlan;
      /** 字符串/字节重复：每个元素的紧凑值描述 */
      stringItem?: { kind: "string"; maxBytes: number; content: string };
      bytesItem?: { kind: "bytes"; maxBytes: number; content: Uint8Array };
    };

// ---------------------------------------------------------------------------
// 分析结果
// ---------------------------------------------------------------------------

export interface CycleEdge {
  from: string;
  field: string;
  number: number;
  edge: "optional-message" | "oneof-message" | "repeated-message";
  to: string;
  /** 该边每环最多可取的元素数（singular 为 1，repeated 为 maxCount） */
  multiplicity: bigint;
}

export interface GrowthCycle {
  /** 环上的记录，cycle[i] -- cycleEdges[i] --> cycle[(i+1) % n] */
  records: string[];
  cycleEdges: CycleEdge[];
  /** 从根到环入口的记录链（不含环上节点） */
  prefix: string[];
  /** 环上每个节点的可终止构造（环入口字段留空），depth 为记录总数 + 1 上界内 */
  terminatingPlans: RecordPlan[];
  /** 从根到达环入口的前缀构造（不含任何环迭代） */
  prefixPlan: RecordPlan;
  /** k >= 0：显式实例化 k 次增长环后的根构造（k=0 即终止构造） */
  planAt: (k: number) => RecordPlan;
  /** planAt(k) 的精确线长，varint 长度前缀跨界的影响自动包含在内 */
  sizeAt: (k: number) => bigint;
}

export interface FieldSizeDetail {
  field: string;
  number: number;
  /** 该字段在所属记录中贡献的完整字节数（tag + 载荷 + 长度前缀） */
  bytes: bigint;
  note: string;
}

export interface BoundedResult {
  outcome: "bounded";
  root: string;
  /** 用户给定的记录深度上限（1..64） */
  depthLimit: number;
  maxBytes: bigint;
  plan: RecordPlan;
  /** 根记录各字段的逐项字节分解，便于手工复验 */
  fieldDetails: FieldSizeDetail[];
}

export interface UnboundedResult {
  outcome: "unbounded";
  root: string;
  cycle: GrowthCycle;
  /** 0 次环迭代（可终止构造）的线长 */
  baseSize: bigint;
}

export interface UnproduceableResult {
  outcome: "unproduceable";
  root: string;
  /** 阻碍构造的必填记录字段链：witness[0] 为根，最后一个记录无法在给定深度内闭合 */
  witness: string[];
  blockedField: { record: string; field: string; number: number; target: string };
  reason: string;
}

export type AnalysisResult = BoundedResult | UnboundedResult | UnproduceableResult;
