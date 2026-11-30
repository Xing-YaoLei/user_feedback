import { bloomPositions, identityKey } from './hash.ts';
import { configsEqual, validateConfig } from './config.ts';
import type {
  ApplyResult,
  BloomConfig,
  PeerSummaryState,
  PublishedRevision,
  RouteDecision,
  SummaryDelta,
  SummarySnapshot,
} from './types.ts';

/** 校验非负整数。 */
function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * 接收侧的摘要副本。
 *
 * 它保存“对端某一代次摘要”的本地镜像：计数向量 + 已应用到的修订号。
 * 发送侧用 `CountingBloomSummary.exportDelta()` 生成稀疏增量，
 * 接收侧用 `applyDelta()` 在基线匹配时增量应用；重复或乱序的更新
 * 会被明确拒绝且不改变本地向量，因此不会重复扣减计数。
 *
 * 当对端重建并更换参数后，代次/参数不再匹配，接收侧用
 * `applySnapshot()` 以整份摘要重新对齐。
 *
 * 与 `CountingBloomSummary` 不同，副本不持有本地订阅者登记表——它只镜像
 * 对端的向量，用于路由时判断“对端是否可能有该兴趣”。
 */
export class SummaryReplica {
  private currentGeneration: number;
  private currentRevision: number;
  private currentConfig: BloomConfig;
  private vector: Uint32Array;

  /**
   * 用一份整份摘要初始化副本（首次对齐）。
   */
  constructor(snapshot: SummarySnapshot) {
    const check = this.validateSnapshot(snapshot);
    if (check !== null) {
      throw new RangeError(check);
    }
    this.currentGeneration = snapshot.generation;
    this.currentRevision = snapshot.revision;
    this.currentConfig = { ...snapshot.config };
    this.vector = Uint32Array.from(snapshot.counts);
  }

  // ------------------------------------------------------------------
  // 基本信息
  // ------------------------------------------------------------------

  get generationId(): number {
    return this.currentGeneration;
  }

  get revision(): number {
    return this.currentRevision;
  }

  get config(): BloomConfig {
    return { ...this.currentConfig };
  }

  publishedRevision(): PublishedRevision {
    return { generation: this.currentGeneration, revision: this.currentRevision };
  }

  /** 返回本地镜像向量的副本。 */
  snapshotVector(): Uint32Array {
    return new Uint32Array(this.vector);
  }

  /** 序列化为整份摘要，便于再次传播或持久化。 */
  exportSnapshot(): SummarySnapshot {
    return {
      generation: this.currentGeneration,
      revision: this.currentRevision,
      config: { ...this.currentConfig },
      counts: Array.from(this.vector),
    };
  }

  /**
   * 查询副本中某主题是否“可能有兴趣”。
   * 只读取该主题对应的哈希位置，与发送侧同一套哈希参数。
   */
  hasSubscription(topic: string): boolean {
    const positions = bloomPositions(
      identityKey('', topic),
      this.currentConfig.size,
      this.currentConfig.hashes,
      this.currentConfig.seed,
    );
    for (const pos of positions) {
      if (this.vector[pos] === 0) {
        return false;
      }
    }
    return true;
  }

  // ------------------------------------------------------------------
  // 增量应用
  // ------------------------------------------------------------------

  /**
   * 应用一份稀疏增量。
   *
   * 只有本地基线与增量完全匹配（同代次、同参数、fromRevision == 本地修订）时才应用：
   * - 已应用过或更旧的更新 → duplicate（不重复扣减）
   * - 缺失中间修订 / 基线重叠 / 顺序颠倒 → out_of_order（不做部分写入）
   * - 代次不同 → generation_mismatch
   * - 参数不同 → config_mismatch
   * 应用前先整体检查下溢，失败则原样保留本地向量。
   */
  applyDelta(delta: SummaryDelta): ApplyResult {
    const structural = this.validateDeltaShape(delta);
    if (structural !== null) {
      return this.result('invalid', false, structural);
    }
    if (delta.generation !== this.currentGeneration) {
      return this.result(
        'generation_mismatch',
        false,
        `增量代次 ${delta.generation} 与本地代次 ${this.currentGeneration} 不同，请用整份摘要重新对齐`,
      );
    }
    if (!configsEqual(delta.config, this.currentConfig)) {
      return this.result(
        'config_mismatch',
        false,
        '增量哈希参数与本地不一致，稀疏位置不可解释，请用整份摘要重新对齐',
      );
    }
    if (delta.toRevision <= this.currentRevision) {
      return this.result(
        'duplicate',
        false,
        `增量目标修订 ${delta.toRevision} 不新于本地修订 ${this.currentRevision}，已忽略`,
      );
    }
    if (delta.fromRevision > this.currentRevision) {
      return this.result(
        'out_of_order',
        false,
        `增量基线修订 ${delta.fromRevision} 超前于本地修订 ${this.currentRevision}，缺少中间更新`,
      );
    }
    if (delta.fromRevision < this.currentRevision) {
      return this.result(
        'out_of_order',
        false,
        `增量基线修订 ${delta.fromRevision} 落后于本地修订 ${this.currentRevision}，存在重叠更新`,
      );
    }

    // 先整体检查下溢，再原子写入，绝不做部分应用
    for (const entry of delta.entries) {
      const next = this.vector[entry.position] + entry.delta;
      if (next < 0) {
        return this.result(
          'underflow',
          false,
          `槽位 ${entry.position} 计数 ${this.vector[entry.position]} 无法承受变化 ${entry.delta}`,
        );
      }
    }
    for (const entry of delta.entries) {
      this.vector[entry.position] += entry.delta;
    }
    this.currentRevision = delta.toRevision;
    return this.result('applied', true);
  }

  private validateDeltaShape(delta: SummaryDelta): string | null {
    if (delta === null || typeof delta !== 'object') {
      return '增量必须为对象';
    }
    if (!isNonNegativeInteger(delta.generation) || !isNonNegativeInteger(delta.fromRevision) || !isNonNegativeInteger(delta.toRevision)) {
      return '增量的代次/修订必须为非负整数';
    }
    if (delta.toRevision < delta.fromRevision) {
      return `增量目标修订 ${delta.toRevision} 小于基线修订 ${delta.fromRevision}`;
    }
    const configError = validateConfigMessage(delta.config);
    if (configError !== null) {
      return configError;
    }
    if (!Array.isArray(delta.entries)) {
      return '增量 entries 必须为数组';
    }
    const seen = new Set<number>();
    for (const entry of delta.entries) {
      if (entry === null || typeof entry !== 'object') {
        return '增量条目必须为对象';
      }
      if (!isNonNegativeInteger(entry.position) || entry.position >= delta.config.size) {
        return `增量位置 ${String(entry.position)} 越界（容量 ${delta.config.size}）`;
      }
      if (!Number.isInteger(entry.delta) || entry.delta === 0) {
        return `增量变化量必须为非零整数，收到 ${String(entry.delta)}`;
      }
      if (seen.has(entry.position)) {
        return `增量中位置 ${entry.position} 重复出现`;
      }
      seen.add(entry.position);
    }
    return null;
  }

  // ------------------------------------------------------------------
  // 整份摘要对齐
  // ------------------------------------------------------------------

  /**
   * 用整份摘要重新对齐。
   *
   * - 同代次同参数且修订更新：整份替换向量，推进到该修订（applied）
   * - 同代次同参数但修订不新：duplicate，保持本地不变
   * - 代次或参数变化：整份替换并切换代次/参数（realigned）
   * - 目标代次落后于本地：out_of_order，保持本地不变
   */
  applySnapshot(snapshot: SummarySnapshot): ApplyResult {
    const structural = this.validateSnapshot(snapshot);
    if (structural !== null) {
      return this.result('invalid', false, structural);
    }
    const sameGeneration = snapshot.generation === this.currentGeneration;
    const sameConfig = configsEqual(snapshot.config, this.currentConfig);

    if (sameGeneration && sameConfig) {
      if (snapshot.revision <= this.currentRevision) {
        return this.result(
          'duplicate',
          false,
          `整份摘要修订 ${snapshot.revision} 不新于本地修订 ${this.currentRevision}，已忽略`,
        );
      }
      this.vector = Uint32Array.from(snapshot.counts);
      this.currentRevision = snapshot.revision;
      return this.result('applied', true, '按整份摘要替换同代次向量');
    }

    if (snapshot.generation < this.currentGeneration) {
      return this.result(
        'out_of_order',
        false,
        `整份摘要代次 ${snapshot.generation} 落后于本地代次 ${this.currentGeneration}`,
      );
    }

    // 代次前进，或同代次参数改变：整份替换，完成重新对齐
    this.currentGeneration = snapshot.generation;
    this.currentRevision = snapshot.revision;
    this.currentConfig = { ...snapshot.config };
    this.vector = Uint32Array.from(snapshot.counts);
    return this.result(
      'realigned',
      true,
      sameGeneration
        ? '哈希参数改变，已用整份摘要重新对齐'
        : `对端已切换到代次 ${snapshot.generation}，已用整份摘要重新对齐`,
    );
  }

  private validateSnapshot(snapshot: SummarySnapshot): string | null {
    if (snapshot === null || typeof snapshot !== 'object') {
      return '整份摘要必须为对象';
    }
    if (!isNonNegativeInteger(snapshot.generation) || !isNonNegativeInteger(snapshot.revision)) {
      return '整份摘要的代次/修订必须为非负整数';
    }
    const configError = validateConfigMessage(snapshot.config);
    if (configError !== null) {
      return configError;
    }
    if (!Array.isArray(snapshot.counts)) {
      return '整份摘要 counts 必须为数组';
    }
    if (snapshot.counts.length !== snapshot.config.size) {
      return `整份摘要 counts 长度 ${snapshot.counts.length} 与容量 ${snapshot.config.size} 不一致`;
    }
    for (let i = 0; i < snapshot.counts.length; i++) {
      if (!isNonNegativeInteger(snapshot.counts[i])) {
        return `整份摘要槽位 ${i} 计数必须为非负整数`;
      }
    }
    return null;
  }

  // ------------------------------------------------------------------
  // 路由判断
  // ------------------------------------------------------------------

  /**
   * 本地副本是否与对端公布的目标状态完全对齐。
   * 对齐 = 代次、修订、哈希参数三者全部一致。
   */
  isAligned(target: PeerSummaryState): boolean {
    return (
      target.generation === this.currentGeneration &&
      target.revision === this.currentRevision &&
      configsEqual(target.config, this.currentConfig)
    );
  }

  /**
   * 针对对端已公布的目标修订做路由判断。
   *
   * - 摘要对齐：按副本向量判断，对端无此兴趣则排除转发；
   * - 未对齐（缺少增量、代次/参数变化等）：保守转发，避免漏转发。
   */
  route(topic: string, target: PeerSummaryState): RouteDecision {
    if (!this.isAligned(target)) {
      return {
        forward: true,
        aligned: false,
        outcome: 'forward_conservative',
        reason: `本地副本停留在代次 ${this.currentGeneration}/修订 ${this.currentRevision}，与对端目标代次 ${target.generation}/修订 ${target.revision} 未对齐，保守转发`,
      };
    }
    if (this.hasSubscription(topic)) {
      return {
        forward: true,
        aligned: true,
        outcome: 'forward_aligned',
        reason: '摘要已对齐且对端可能有该兴趣，转发',
      };
    }
    return {
      forward: false,
      aligned: true,
      outcome: 'exclude_aligned',
      reason: '摘要已对齐且对端摘要显示无此兴趣，排除转发',
    };
  }

  // ------------------------------------------------------------------
  // 内部工具
  // ------------------------------------------------------------------

  private result(status: ApplyResult['status'], applied: boolean, reason?: string): ApplyResult {
    return {
      status,
      applied,
      revision: this.currentRevision,
      generation: this.currentGeneration,
      reason,
    };
  }
}

/** 校验配置并返回可读错误（用于结构校验，不抛异常）。 */
function validateConfigMessage(config: BloomConfig): string | null {
  try {
    validateConfig(config);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}
