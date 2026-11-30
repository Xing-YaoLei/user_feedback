/**
 * 计数 Bloom 兴趣摘要的公共类型。
 */

/** 哈希参数与向量容量，由调用方指定。 */
export interface BloomConfig {
  /** 计数向量长度（位/槽数量），必须为正整数。 */
  size: number;
  /** 每个主题命中的哈希位置数量，必须为正整数。 */
  hashes: number;
  /** Murmur3 基础种子；更换种子等价于更换整套哈希参数。 */
  seed: number;
}

/** 一次登记/撤销操作的结果。 */
export interface MutationResult {
  /** 该订阅者此前是否已登记在该主题上（登记）/ 是否实际存在（撤销）。 */
  changed: boolean;
  /** 操作后该主题是否仍有至少一个订阅者。 */
  topicActive: boolean;
  /** 操作后该主题上的订阅者数量。 */
  subscriberCount: number;
  /** 操作后的本地修订号；向量未变化时修订号保持不变。 */
  revision: number;
}

/** 重建所处的阶段。 */
export type RebuildPhase = 'sweep' | 'drain' | 'paused' | 'aborted' | 'published';

/** 发起分步重建时的预算与节奏控制。 */
export interface RebuildOptions {
  /**
   * 候选向量可接受的不同有效主题数量上限。
   * 当候选占用（已接受主题数）超过该预算时，候选被明确中止，
   * 已经在当前（旧）代次上接受的登记继续有效。
   */
  topicBudget?: number;
  /** 每个 step() 在 sweep 阶段最多处理的主题数量，默认 1。 */
  batchSize?: number;
}

/** 重建进度快照。 */
export interface RebuildProgress {
  phase: RebuildPhase;
  /** sweep 阶段剩余待处理的主题数。 */
  remaining: number;
  /** 开始重建时纳入扫描的主题总数。 */
  total: number;
  /** 候选已经接受的不同有效主题数。 */
  accepted: number;
  /** 重建期间挂起、将在 drain 阶段对账的脏主题数。 */
  pendingChanges: number;
  /** 中止原因（仅在 aborted 时存在）。 */
  abortReason?: string;
}

/** 代次描述信息。 */
export interface GenerationInfo {
  /** 代次编号，初始为 0，每次成功发布后递增。 */
  generation: number;
  config: BloomConfig;
  /** 该代次向量当前的槽位总和（诊断用）。 */
  vectorSum: number;
}

/**
 * 已发布代次 + 修订号的组合。
 *
 * 修订号在单个代次内从 0 开始，每当向量因“主题首次出现/最后消失”而实际变化时 +1。
 * 同一代次内 (generation, revision) 唯一标识一份摘要状态。
 */
export interface PublishedRevision {
  generation: number;
  revision: number;
}

/** 稀疏增量中的一项：某个槽位上的计数变化量（+1 或 -1）。 */
export interface DeltaEntry {
  position: number;
  /** 非零整数；正数表示新增主题贡献，负数表示撤销主题贡献。 */
  delta: number;
}

/**
 * 一份稀疏增量：把接收方从 (generation, fromRevision) 推进到 (generation, toRevision)。
 *
 * 增量只包含实际发生变化的槽位，因此在“链路上只有几个位置变动”时远小于整份摘要。
 * 增量携带生成时的哈希参数，接收方据此做参数匹配校验。
 */
export interface SummaryDelta {
  generation: number;
  fromRevision: number;
  toRevision: number;
  config: BloomConfig;
  /** 按 position 升序、position 唯一、delta 非零。 */
  entries: DeltaEntry[];
}

/**
 * 整份摘要：用于首次对齐、代次切换或参数改变后的重新对齐。
 */
export interface SummarySnapshot {
  generation: number;
  revision: number;
  config: BloomConfig;
  /** 稠密计数向量；长度必须等于 config.size。 */
  counts: number[];
}

/** 接收侧应用更新（增量或整份摘要）的结果状态。 */
export type ApplyStatus =
  | 'applied'
  /** 整份摘要因代次或参数变化而重新对齐（整份替换，而非增量叠加）。 */
  | 'realigned'
  /** 已经应用过该修订或更新更旧，直接忽略（绝不重复扣减）。 */
  | 'duplicate'
  /** 修订不连续（缺失中间增量或与本地基线重叠），无法安全应用。 */
  | 'out_of_order'
  /** 代次不同（对端已重建并发布新一代），需要整份摘要重新对齐。 */
  | 'generation_mismatch'
  /** 哈希参数不同，稀疏位置不可解释，需要整份摘要重新对齐。 */
  | 'config_mismatch'
  /** 应用后会出现负计数（不变量被破坏），拒绝并且不做部分写入。 */
  | 'underflow'
  /** 结构非法（位置越界、非整数、负计数等）。 */
  | 'invalid';

/** 接收侧应用一次更新的结果。 */
export interface ApplyResult {
  status: ApplyStatus;
  /** 是否真正改变了本地向量。 */
  applied: boolean;
  /** 应用后（或保持不变时）接收侧的本地修订号。 */
  revision: number;
  /** 接收侧当前代次。 */
  generation: number;
  /** 被拒绝、忽略或重新对齐时的可读原因。 */
  reason?: string;
}

/** 对端已公布的摘要状态：代次、修订号与哈希参数。 */
export interface PeerSummaryState extends PublishedRevision {
  config: BloomConfig;
}

/** 路由判断的结论类型。 */
export type RouteOutcome =
  /** 摘要对齐，且对端摘要显示无此兴趣：排除转发。 */
  | 'exclude_aligned'
  /** 摘要对齐，且对端摘要显示可能有此兴趣：转发。 */
  | 'forward_aligned'
  /** 摘要未对齐：保守转发（宁可多转发，不漏转发）。 */
  | 'forward_conservative';

/** 一次路由判断的结果。 */
export interface RouteDecision {
  /** 是否应把消息转发给该对端。 */
  forward: boolean;
  /** 本地摘要是否与对端公布的目标修订完全对齐。 */
  aligned: boolean;
  outcome: RouteOutcome;
  reason: string;
}
