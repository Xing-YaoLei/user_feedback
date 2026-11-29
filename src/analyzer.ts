// 核心分析器。
//
// 有界模式：自底向上按“剩余可嵌套层数”记忆化，逐字段求精确最大贡献，
// 所有字节数用 bigint 精确累加；记录长度前缀随内容增长重新取最短 varint，
// 因此 varint 跨界自动计入。
//
// 无界模式：先做可构造性最小不动点；不可构造 -> unproduceable；
// 自愿边上存在可达有向环 -> unbounded，给出增长环、终止构造与 planAt/sizeAt；
// 否则记录依赖是 DAG，有限深度即可取到全局最大值，返回 bounded。

import type {
  BoundedResult,
  CycleEdge,
  FieldAssignment,
  FieldSizeDetail,
  GrowthCycle,
  RecordDef,
  RecordPlan,
  Schema,
  UnboundedResult,
  UnproduceableResult,
  ValuePlan,
} from "./types.ts";
import { tagSize, uvarintSize } from "./varint.ts";
import {
  isNumericScalar,
  lengthDelimitedPayload,
  maxScalarPlan,
  scalarVarintPayload,
} from "./scalar.ts";
import {
  buildGraph,
  computeConstructible,
  findGrowthCycle,
  findUnproduceableWitness,
  type GraphEdge,
  type RecordGraph,
} from "./graph.ts";

export const WIRE_VARINT = 0;
export const WIRE_LEN_DELIM = 2;

// ---------------------------------------------------------------------------
// 环策略：分析某个记录实例时，对特定字段强制留空（用于终止构造与环迭代）
// ---------------------------------------------------------------------------

interface FieldId {
  record: string;
  field: string;
  number?: number; // oneof 选项编号；其它字段省略
}

type FieldPolicy = "empty";

export interface PolicyMap {
  map: Map<string, FieldPolicy[]>; // key: record + "|" + field + "|" + number
}

function policyKey(id: FieldId): string {
  return `${id.record}|${id.field}|${id.number ?? ""}`;
}

export function makePolicy(entries: FieldId[]): PolicyMap {
  const map = new Map<string, FieldPolicy[]>();
  for (const e of entries) {
    const key = policyKey(e);
    const list = map.get(key) ?? [];
    list.push("empty");
    map.set(key, list);
  }
  return { map };
}

const NO_POLICY: PolicyMap = { map: new Map() };

function isSuppressed(policy: PolicyMap, id: FieldId): boolean {
  return policy.map.has(policyKey(id));
}

// ---------------------------------------------------------------------------
// 分析上下文
// ---------------------------------------------------------------------------

interface Blocked {
  blocked: true;
  witness: string[];
  blockedField: { record: string; field: string; number: number; target: string };
}

interface Ok {
  blocked: false;
  plan: RecordPlan;
}

type RecResult = Ok | Blocked;

interface Ctx {
  graph: RecordGraph;
  depthLimit: number;
  policy: PolicyMap;
  memo: Map<string, RecResult>;
}

interface Contribution {
  assignment: FieldAssignment | null; // null 表示该字段不写出（空重复 / 空 oneof / 被策略留空）
  bytes: bigint;
  detail: FieldSizeDetail;
}

// ---------------------------------------------------------------------------
// 有界分析入口
// ---------------------------------------------------------------------------

export function analyzeBounded(schema: Schema, depthLimit: number): BoundedResult | UnproduceableResult {
  if (!Number.isInteger(depthLimit) || depthLimit < 1 || depthLimit > 64) {
    throw new Error("depthLimit 必须是 1..64 的整数");
  }
  const graph = buildGraph(schema);
  const ctx: Ctx = { graph, depthLimit, policy: NO_POLICY, memo: new Map() };
  const result = analyzeRecord(schema.root, depthLimit, ctx);
  if (result.blocked) {
    return {
      outcome: "unproduceable",
      root: schema.root,
      witness: result.witness,
      blockedField: result.blockedField,
      reason:
        `深度上限 ${depthLimit} 内，必填记录字段链 ${result.witness.join(" -> ")} 无法闭合：` +
        `记录 ${result.blockedField.target} 需要再嵌套一层但已达深度上限`,
    };
  }
  assignNestingDepths(result.plan, 1);
  const detailMap = detailCache.get(result.plan);
  const fieldDetails: FieldSizeDetail[] = result.plan.assignments.map((a) => {
    const d = detailMap?.get(a.field);
    if (!d) throw new Error("内部错误：字段明细缺失");
    return d;
  });
  return {
    outcome: "bounded",
    root: schema.root,
    depthLimit,
    maxBytes: result.plan.bytes,
    plan: result.plan,
    fieldDetails,
  };
}

/** 计划 -> 字段明细的暂存（分析期填充，结果期读取） */
const detailCache = new WeakMap<RecordPlan, Map<string, FieldSizeDetail>>();

// ---------------------------------------------------------------------------
// 记录递归
// ---------------------------------------------------------------------------

function analyzeRecord(name: string, remaining: number, ctx: Ctx): RecResult {
  if (remaining <= 0) {
    // 已达记录深度上限：当前记录实例无法在此层出现。见证只含当前节点，
    // 由上层必填边拼接成完整链；阻断字段信息在 makeBlocked 中补全。
    const blocked: Blocked = {
      blocked: true,
      witness: [name],
      blockedField: { record: name, field: "(depth limit)", number: 0, target: name },
    };
    return blocked;
  }

  const key = `${name}#${remaining}`;
  const cached = ctx.memo.get(key);
  // 阻断结果不缓存：每个父级需要自己那条新鲜的深度见证链。
  if (cached && !cached.blocked) return cached;

  const rec = ctx.graph.records.get(name)!;
  const assignments: FieldAssignment[] = [];
  const details = new Map<string, FieldSizeDetail>();
  let total = 0n;

  for (const field of rec.fields) {
    const c = analyzeField(name, field, remaining, ctx);
    if (c === "blocked") {
      return makeBlocked(name, field, remaining, ctx);
    }
    total += c.bytes;
    if (c.assignment) assignments.push(c.assignment);
    details.set(field.name, c.detail);
  }

  // 记录自身编码 = 各字段之和；长度前缀在父级按该值取最短 varint。
  const plan: RecordPlan = { kind: "record", record: name, assignments, bytes: total, nestingDepth: 0 };
  detailCache.set(plan, details);
  const ok: Ok = { blocked: false, plan };
  ctx.memo.set(key, ok);
  return ok;
}

function makeBlocked(
  owner: string,
  field: RecordDef["fields"][number],
  remaining: number,
  ctx: Ctx,
): Blocked {
  // 只有必填记录字段会阻断。重新触发子分析取得新鲜的阻断见证；阻断只沿
  // 必填链向下且深度有限（<=64），不会重复展开或指数膨胀。
  if (field.kind === "message" && field.required) {
    const sub = analyzeRecord(field.record, remaining - 1, ctx);
    if (sub.blocked) {
      return {
        blocked: true,
        witness: [owner, ...sub.witness],
        blockedField: {
          record: owner,
          field: field.name,
          number: field.number,
          target: field.record,
        },
      };
    }
  }
  // 兜底（理论上不会走到）
  const target = field.kind === "message" ? field.record
    : field.kind === "repeated" && field.element === "message" ? field.record!
    : owner;
  const number = field.kind === "oneof" ? 0 : field.number;
  return {
    blocked: true,
    witness: [owner, target],
    blockedField: { record: owner, field: field.name, number, target },
  };
}

function analyzeField(
  owner: string,
  field: RecordDef["fields"][number],
  remaining: number,
  ctx: Ctx,
): Contribution | "blocked" {
  switch (field.kind) {
    case "scalar":
      return scalarContribution(field, field.required);

    case "message": {
      if (isSuppressed(ctx.policy, { record: owner, field: field.name })) {
        return emptyContribution(field.name, field.number, "策略留空（环终止边）");
      }
      const sub = analyzeRecord(field.record, remaining - 1, ctx);
      if (sub.blocked) {
        if (field.required) return "blocked";
        return emptyContribution(field.name, field.number,
          `可选记录 ${field.record} 在剩余深度 ${remaining - 1} 内无法构造，缺省不写`);
      }
      return messageContribution(field.name, field.number, sub.plan, field.required);
    }

    case "repeated": {
      if (isSuppressed(ctx.policy, { record: owner, field: field.name })) {
        return emptyContribution(field.name, field.number, "策略留空（环终止边）");
      }
      return repeatedContribution(field, remaining, ctx);
    }

    case "oneof": {
      return oneofContribution(owner, field, remaining, ctx);
    }
  }
}

// ---------------------------------------------------------------------------
// 标量字段
// ---------------------------------------------------------------------------

function scalarContribution(
  field: Extract<RecordDef["fields"][number], { kind: "scalar" }>,
  required: boolean,
): Contribution {
  const plan = maxScalarPlan(field.scalar, field.maxBytes);
  let bytes: bigint;
  let note: string;
  if (field.scalar === "string" || field.scalar === "bytes") {
    const payload = lengthDelimitedPayload(plan);
    bytes = tagSize(field.number, WIRE_LEN_DELIM) + uvarintSize(payload) + payload;
    note = `${field.scalar} 最大 ${field.maxBytes} 字节 = tag + len(${uvarintSize(payload)}B 前缀) + 载荷`;
  } else {
    const payload = scalarVarintPayload(plan);
    bytes = tagSize(field.number, WIRE_VARINT) + payload;
    note = `${field.scalar} 规范最大值 varint 载荷 ${payload}B + tag`;
  }
  return {
    assignment: { field: field.name, number: field.number, value: plan },
    bytes,
    detail: { field: field.name, number: field.number, bytes, note: `${required ? "必填" : "可选"}｜${note}` },
  };
}

function emptyContribution(field: string, number: number, note: string): Contribution {
  return {
    assignment: null,
    bytes: 0n,
    detail: { field, number, bytes: 0n, note },
  };
}

// ---------------------------------------------------------------------------
// 单值记录字段
// ---------------------------------------------------------------------------

function messageContribution(
  fieldName: string,
  number: number,
  sub: RecordPlan,
  required: boolean,
): Contribution {
  const prefix = uvarintSize(sub.bytes);
  const bytes = tagSize(number, WIRE_LEN_DELIM) + prefix + sub.bytes;
  return {
    assignment: { field: fieldName, number, value: sub },
    bytes,
    detail: {
      field: fieldName,
      number,
      bytes,
      note: `${required ? "必填" : "可选"}记录 = tag + len(${prefix}B 前缀) + 内容 ${sub.bytes}B`,
    },
  };
}

// ---------------------------------------------------------------------------
// 重复字段
// ---------------------------------------------------------------------------

function repeatedContribution(
  field: Extract<RecordDef["fields"][number], { kind: "repeated" }>,
  remaining: number,
  ctx: Ctx,
): Contribution | "blocked" {
  const count = typeof field.maxCount === "bigint" ? field.maxCount : BigInt(field.maxCount);
  if (count === 0n) {
    return emptyContribution(field.name, field.number, "maxCount=0：空重复不写出");
  }

  if (field.element !== "message" && isNumericScalar(field.element)) {
    // 数值重复：单个 packed 块
    const item = maxScalarPlan(field.element, field.maxBytes);
    const perItem = scalarVarintPayload(item);
    const payload = perItem * count;
    const bytes = tagSize(field.number, WIRE_LEN_DELIM) + uvarintSize(payload) + payload;
    const value: ValuePlan = {
      kind: "repeated",
      element: field.element,
      packed: true,
      count,
      item,
    };
    return {
      assignment: { field: field.name, number: field.number, value },
      bytes,
      detail: {
        field: field.name,
        number: field.number,
        bytes,
        note: `packed ${field.element} × ${count}：单块载荷 ${payload}B（每项 ${perItem}B）+ tag + len 前缀`,
      },
    };
  }

  if (field.element === "string" || field.element === "bytes") {
    // 字符串/字节重复：逐项编码，每项自带 tag、长度前缀
    const item = maxScalarPlan(field.element, field.maxBytes);
    const payload = lengthDelimitedPayload(item);
    const perEntry = tagSize(field.number, WIRE_LEN_DELIM) + uvarintSize(payload) + payload;
    const bytes = perEntry * count;
    const value: ValuePlan = {
      kind: "repeated",
      element: field.element,
      packed: false,
      count,
      stringItem: field.element === "string"
        ? { kind: "string", maxBytes: field.maxBytes as number, content: (item as { content: string }).content }
        : undefined,
      bytesItem: field.element === "bytes"
        ? { kind: "bytes", maxBytes: field.maxBytes as number, content: (item as { content: Uint8Array }).content }
        : undefined,
    };
    return {
      assignment: { field: field.name, number: field.number, value },
      bytes,
      detail: {
        field: field.name,
        number: field.number,
        bytes,
        note: `${field.element} 重复 × ${count}：每项 tag + len + ${payload}B = ${perEntry}B，合计 ${bytes}B`,
      },
    };
  }

  // 记录重复：逐项编码。重复字段永远可降级为空（不写），因此子记录在当前
  // 深度不可构造时不阻断整个记录，而是返回空贡献。
  const sub = analyzeRecord(field.record!, remaining - 1, ctx);
  if (sub.blocked) {
    return emptyContribution(field.name, field.number,
      `记录重复 ${field.record} 在剩余深度 ${remaining - 1} 内不可构造，降级为空重复不写`);
  }
  const perEntry = tagSize(field.number, WIRE_LEN_DELIM) + uvarintSize(sub.plan.bytes) + sub.plan.bytes;
  const bytes = perEntry * count;
  const value: ValuePlan = {
    kind: "repeated",
    element: "message",
    packed: false,
    count,
    itemPlan: sub.plan,
  };
  return {
    assignment: { field: field.name, number: field.number, value },
    bytes,
    detail: {
      field: field.name,
      number: field.number,
      bytes,
      note: `记录重复 × ${count}：每项 tag + len + 内容 ${sub.plan.bytes}B = ${perEntry}B，合计 ${bytes}B`,
    },
  };
}

// ---------------------------------------------------------------------------
// oneof：取线长最大的可构造选项；可缺省
// ---------------------------------------------------------------------------

function oneofContribution(
  owner: string,
  field: Extract<RecordDef["fields"][number], { kind: "oneof" }>,
  remaining: number,
  ctx: Ctx,
): Contribution | "blocked" {
  let best: Contribution | null = null;

  for (const opt of field.options) {
    if (isSuppressed(ctx.policy, { record: owner, field: field.name, number: opt.number })) {
      continue;
    }
    let c: Contribution;
    if (opt.type === "message") {
      const sub = analyzeRecord(opt.record!, remaining - 1, ctx);
      if (sub.blocked) continue; // 该选项当前深度不可构造，跳过（oneof 可缺省）
      c = messageContribution(field.name, opt.number, sub.plan, false);
      c.detail.note = `oneof 选项 ${opt.name}（记录 ${opt.record}）｜${c.detail.note}`;
    } else if (isNumericScalar(opt.type)) {
      const item = maxScalarPlan(opt.type, opt.maxBytes);
      const payload = scalarVarintPayload(item);
      const bytes = tagSize(opt.number, WIRE_VARINT) + payload;
      c = {
        assignment: { field: field.name, number: opt.number, value: item },
        bytes,
        detail: {
          field: field.name,
          number: opt.number,
          bytes,
          note: `oneof 选项 ${opt.name}（${opt.type}）｜tag + varint 载荷 ${payload}B`,
        },
      };
    } else {
      const item = maxScalarPlan(opt.type, opt.maxBytes);
      const payload = lengthDelimitedPayload(item);
      const bytes = tagSize(opt.number, WIRE_LEN_DELIM) + uvarintSize(payload) + payload;
      c = {
        assignment: { field: field.name, number: opt.number, value: item },
        bytes,
        detail: {
          field: field.name,
          number: opt.number,
          bytes,
          note: `oneof 选项 ${opt.name}（${opt.type} ${opt.maxBytes}B）｜tag + len + 载荷`,
        },
      };
    }
    if (!best || c.bytes > best.bytes) best = c;
  }

  if (!best) {
    return emptyContribution(field.name, 0, "oneof 缺省（所有选项被留空或当前深度不可构造）");
  }
  return best;
}

// ---------------------------------------------------------------------------
// 嵌套层数标注
// ---------------------------------------------------------------------------

function assignNestingDepths(plan: RecordPlan, depth: number): void {
  plan.nestingDepth = depth;
  for (const a of plan.assignments) {
    walkValue(a.value, depth);
  }
}

function walkValue(value: ValuePlan, depth: number): void {
  if (isRecordPlan(value)) {
    assignNestingDepths(value, depth + 1);
  } else if (value.kind === "repeated") {
    if (value.itemPlan) assignNestingDepths(value.itemPlan, depth + 1);
  }
  // 标量与 oneof-empty 无子记录
}

function isRecordPlan(value: ValuePlan): value is RecordPlan {
  return value.kind === "record";
}

// ---------------------------------------------------------------------------
// 无界分析
// ---------------------------------------------------------------------------

export function analyzeUnbounded(
  schema: Schema,
): BoundedResult | UnboundedResult | UnproduceableResult {
  const graph = buildGraph(schema);
  const constructible = computeConstructible(graph);

  if (!constructible.has(schema.root)) {
    const { witness, blockedField } = findUnproduceableWitness(graph, schema.root, constructible);
    return {
      outcome: "unproduceable",
      root: schema.root,
      witness,
      blockedField: {
        record: blockedField.from,
        field: blockedField.field,
        number: blockedField.number,
        target: blockedField.to,
      },
      reason:
        `必填记录字段链 ${witness.join(" -> ")} 无法产生任何有限合法值` +
        (witness[witness.length - 1] === blockedField.to && witness.indexOf(blockedField.to) !== witness.length - 1
          ? "（必填边构成环，深度无论多大都无法闭合）"
          : `（记录 ${blockedField.to} 自身不可构造）`),
    };
  }

  const found = findGrowthCycle(graph, schema.root, constructible);
  if (!found) {
    // 依赖图无环：记录总数 N 的深度预算足以展开全部路径，取到全局最大值。
    return analyzeBounded(schema, graph.records.size + 1);
  }

  return buildUnbounded(schema, graph, found);
}

function buildUnbounded(
  schema: Schema,
  graph: RecordGraph,
  found: NonNullable<ReturnType<typeof findGrowthCycle>>,
): UnboundedResult {
  const n = graph.records.size;
  const dLimit = n + 1;
  const { cycle, cycleEdges, prefix, prefixEdges } = found;

  // 环策略：终止构造里压掉“所有”环边（任意环节点沿任意环边都不再下钻），
  // 这样环被彻底切断，递归只在有限的非环侧枝上展开，终止构造即该节点在
  // 不含任何环迭代时的最大有限形态。无需深度截断，以免误伤侧枝记录字段。
  const terminatePolicyEntries = cycleEdges.map((e) => edgeFieldId(e.from, e));
  const terminateCtx: Ctx = {
    graph,
    depthLimit: dLimit,
    policy: makePolicy(terminatePolicyEntries),
    memo: new Map(),
  };
  const terminatingResults = cycle.map((node) => analyzeRecord(node, dLimit, terminateCtx));
  for (const r of terminatingResults) {
    if (r.blocked) throw new Error("内部错误：可构造记录在终止策略下分析失败");
  }
  const terminatingPlans = terminatingResults.map((r) => (r as Ok).plan);
  // 这些计划会作为子节点被反复嵌入；先标 0，最终由 planAt 从根统一重标。
  terminatingPlans.forEach((p) => assignNestingDepths(p, 0));
  // planAt(k)：环迭代 k 次，最后由环首的终止构造闭合；外层再套前缀。
  // 环 cycle[0]..cycle[n-1]，cycleEdges[i] 从 cycle[i] 指向 cycle[(i+1) mod n]。
  const planAt = (k: number): RecordPlan => {
    if (!Number.isInteger(k) || k < 0) throw new Error("k 必须是非负整数");

    // 环的最深处：最后一个节点 cycle[n-1] 的终止构造（其环边留空而终止）
    let current: RecordPlan = clonePlan(terminatingPlans[cycle.length - 1]);
    // k 轮完整环迭代：从环尾向环首逐层包裹，每包一层就接上对应的下一环节点
    for (let iter = 0; iter < k; iter++) {
      for (let i = cycle.length - 1; i >= 0; i--) {
        const edge = cycleEdges[i];
        const base = clonePlan(terminatingPlans[i]);
        current = insertEdge(graph, edge, base, current);
      }
    }
    // k=0 时 current 是 cycle[n-1]；环首 cycle[0]..cycle[n-2] 仍需作为外壳，
    // 使最终根始终是 cycle[0]，且 cycle[n-1] 经 cycleEdges[n-1] 挂在 cycle[n-2] 下。
    for (let i = cycle.length - 2; i >= 0; i--) {
      const edge = cycleEdges[i];
      const base = clonePlan(terminatingPlans[i]);
      current = insertEdge(graph, edge, base, current);
    }

    if (prefix.length === 0) {
      assignNestingDepths(current, 1);
      return current;
    }

    // 前缀：prefix[0]=root，prefixEdges[i] 从 prefix[i] 指向 prefix[i+1]（或环首）。
    // 从最靠近环的节点向外逐层套外壳，每层外壳在对应前缀边上留空后取最大构造。
    let rootPlan: RecordPlan = current;
    for (let i = prefix.length - 1; i >= 0; i--) {
      const edge = prefixEdges[i];
      const baseOwner = prefix[i];
      const ctx: Ctx = {
        graph,
        depthLimit: dLimit,
        policy: makePolicy([edgeFieldId(baseOwner, edge)]),
        memo: new Map(),
      };
      const baseRes = analyzeRecord(baseOwner, dLimit, ctx);
      if (baseRes.blocked) throw new Error("内部错误：前缀终止构造失败");
      const base = clonePlan(baseRes.plan);
      rootPlan = insertEdge(graph, edge, base, rootPlan);
    }
    assignNestingDepths(rootPlan, 1);
    return rootPlan;
  };

  const basePlan = planAt(0);
  const sizeAt = (k: number): bigint => planAt(k).bytes;

  const cycleEdgeViews: CycleEdge[] = cycleEdges.map((e) => ({
    from: e.from,
    field: e.field,
    number: e.number,
    edge: e.kind === "optional-message"
      ? "optional-message"
      : e.kind === "oneof-message"
        ? "oneof-message"
        : "repeated-message",
    to: e.to,
    multiplicity: e.multiplicity,
  }));

  // 前缀终止构造（用于报告复验）：压掉最后一条前缀边（环入口）与所有环边，
  // 得到“仅前缀、环节点取终止形态”的根计划，不含任何环迭代。
  let prefixPlan: RecordPlan;
  if (prefix.length === 0) {
    prefixPlan = clonePlan(basePlan);
  } else {
    const lastEdge = prefixEdges[prefixEdges.length - 1];
    const entries = [edgeFieldId(prefix[prefix.length - 1], lastEdge), ...terminatePolicyEntries];
    const ctx: Ctx = {
      graph,
      depthLimit: dLimit,
      policy: makePolicy(entries),
      memo: new Map(),
    };
    const r = analyzeRecord(prefix[0], dLimit, ctx);
    if (r.blocked) throw new Error("内部错误：前缀计划失败");
    prefixPlan = clonePlan(r.plan);
    assignNestingDepths(prefixPlan, 1);
  }

  const growth: GrowthCycle = {
    records: [...cycle],
    cycleEdges: cycleEdgeViews,
    prefix: [...prefix],
    terminatingPlans: terminatingPlans.map(clonePlan),
    prefixPlan,
    planAt,
    sizeAt,
  };

  return {
    outcome: "unbounded",
    root: schema.root,
    cycle: growth,
    baseSize: basePlan.bytes,
  };
}

function edgeFieldId(owner: string, edge: GraphEdge): FieldId {
  return {
    record: owner,
    field: edge.field,
    number: edge.kind === "oneof-message" ? edge.number : undefined,
  };
}

/**
 * 在 base 记录实例的指定边字段上插入 child：
 * - singular 边：直接赋值 child；
 * - oneof 边：以该选项编号赋值；
 * - repeated 边：count 置 1，itemPlan 指向 child（终止构造里该字段本为空）。
 * 插入后重新计算受影响记录的 bytes（长度前缀跨界由此自然反映）。
 */
function insertEdge(
  graph: RecordGraph,
  edge: GraphEdge,
  base: RecordPlan,
  child: RecordPlan,
): RecordPlan {
  let value: ValuePlan;
  if (edge.kind === "repeated-message") {
    // 终止构造里该重复字段本为空；环迭代按边的 multiplicity（= maxCount）放满，
    // 与有界分析在相同嵌套层数下的最大构造完全一致。
    value = {
      kind: "repeated",
      element: "message",
      packed: false,
      count: edge.multiplicity,
      itemPlan: child,
    };
  } else {
    // 可选记录边 / oneof 记录选项：直接以子记录赋值
    value = child;
  }
  base.assignments = base.assignments.filter((a) => a.field !== edge.field);
  base.assignments.push({ field: edge.field, number: edge.number, value });
  recomputeBytes(graph, base);
  return base;
}

/** 自底向上重算计划树中每个记录节点的 bytes（与分析器同一套线长公式） */
function recomputeBytes(graph: RecordGraph, plan: RecordPlan): void {
  let total = 0n;
  for (const a of plan.assignments) {
    total += assignmentBytes(graph, a);
  }
  plan.bytes = total;
}

function assignmentBytes(graph: RecordGraph, a: FieldAssignment): bigint {
  const v = a.value;
  if (isRecordPlan(v)) {
    recomputeBytes(graph, v);
    return tagSize(a.number, WIRE_LEN_DELIM) + uvarintSize(v.bytes) + v.bytes;
  }
  if (v.kind === "repeated") {
    if (v.packed) {
      const perItem = scalarVarintPayload(v.item!);
      const payload = perItem * v.count;
      return tagSize(a.number, WIRE_LEN_DELIM) + uvarintSize(payload) + payload;
    }
    if (v.element === "message") {
      const child = v.itemPlan!;
      recomputeBytes(graph, child);
      const perEntry = tagSize(a.number, WIRE_LEN_DELIM) + uvarintSize(child.bytes) + child.bytes;
      return perEntry * v.count;
    }
    if (v.element === "string") {
      const payload = BigInt(v.stringItem!.maxBytes);
      const perEntry = tagSize(a.number, WIRE_LEN_DELIM) + uvarintSize(payload) + payload;
      return perEntry * v.count;
    }
    const payload = BigInt(v.bytesItem!.maxBytes);
    const perEntry = tagSize(a.number, WIRE_LEN_DELIM) + uvarintSize(payload) + payload;
    return perEntry * v.count;
  }
  if (v.kind === "string" || v.kind === "bytes") {
    const payload = BigInt(v.maxBytes);
    return tagSize(a.number, WIRE_LEN_DELIM) + uvarintSize(payload) + payload;
  }
  if (v.kind === "oneof-empty") return 0n;
  return tagSize(a.number, WIRE_VARINT) + scalarVarintPayload(v);
}

/** 深拷贝计划（bigint/Uint8Array 保持不可变即可，记录结构需独立） */
function clonePlan(plan: RecordPlan): RecordPlan {
  return {
    kind: "record",
    record: plan.record,
    bytes: plan.bytes,
    nestingDepth: plan.nestingDepth,
    assignments: plan.assignments.map(cloneAssignment),
  };
}

function cloneAssignment(a: FieldAssignment): FieldAssignment {
  return { field: a.field, number: a.number, value: cloneValue(a.value) };
}

function cloneValue(v: ValuePlan): ValuePlan {
  if (isRecordPlan(v)) return clonePlan(v);
  if (v.kind === "repeated") {
    return {
      ...v,
      itemPlan: v.itemPlan ? clonePlan(v.itemPlan) : undefined,
      bytesItem: v.bytesItem ? { ...v.bytesItem, content: v.bytesItem.content } : undefined,
    };
  }
  if (v.kind === "bytes") return { ...v, content: v.content };
  return { ...v };
}
