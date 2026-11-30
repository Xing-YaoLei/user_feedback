import { RetentionError, TokenMismatchError } from './types.ts';
import type {
  BrokerAdapter,
  FetchBatch,
  RecoveryOutcome,
  RecoveryStats,
  ResetReason,
} from './types.ts';
import { recoverPosition, resumeConsumption } from './recovery.ts';
import type { TicketStore } from './ticket-store.ts';

/** 组内单个分区提交的恢复材料。分区之间不共享票据、预算或日志凭证。 */
export interface PartitionRecoverySpec {
  /** 分区标识，在组内唯一，用于在结果中定位分区。 */
  partition: string;
  /** 该分区自己的本地票据。 */
  store: TicketStore;
  /** 该分区自己的 broker 适配器（日志凭证按分区独立校验）。 */
  adapter: BrokerAdapter;
  /** 该分区的 epoch 查询预算；首次读取重试沿用剩余部分，不重置。 */
  queryBudget: number;
  /** 单次 recoverPosition 内允许的 token 变更轮数。 */
  maxRounds?: number;
  /** 该分区因首次读取遇到凭证变化而重新求证的次数上限。 */
  maxAttempts?: number;
}

export interface GroupRecoveryOptions {
  /** 每个分区的默认重试上限（`spec.maxAttempts` 可覆盖），默认 8。 */
  maxAttemptsPerPartition?: number;
}

export type RecoveredOutcome = Extract<RecoveryOutcome, { kind: 'recovered' }>;
export type FailedOutcome = Exclude<RecoveryOutcome, { kind: 'recovered' }>;

export type PartitionFailureReason =
  | ResetReason
  | 'query-budget-exhausted'
  | 'token-unstable';

/** 分区已取得通过校验的首次读取。 */
export interface PartitionRecoveredResult {
  partition: string;
  kind: 'recovered';
  /** 该分区的恢复证明：position/token/leaderEpoch。首次读取绑定其中的 token。 */
  outcome: RecoveredOutcome;
  /** 通过适配器原子校验的首次读取批次（`batch.token === outcome.token`）。 */
  batch: FetchBatch;
  /** 跨首次读取重试累计的恢复统计。 */
  stats: RecoveryStats;
  /** 恢复 + 首次读取的尝试次数；> 1 表示因凭证变化重新求证过。 */
  attempts: number;
}

/** 分区最终需要重置或在预算内无法确定。 */
export interface PartitionFailedResult {
  partition: string;
  kind: 'reset-required' | 'undetermined';
  reason: PartitionFailureReason;
  detail: string;
  /** 跨首次读取重试累计的恢复统计（epochQueries 即已消耗的查询预算）。 */
  stats: RecoveryStats;
  attempts: number;
}

export type PartitionRecoveryResult =
  | PartitionRecoveredResult
  | PartitionFailedResult;

export interface GroupRecoveryStats {
  partitionCount: number;
  recoveredPartitions: number;
  failedPartitions: number;
  epochQueries: number;
  rounds: number;
  discardedLateReplies: number;
  /** 因首次读取凭证变化而重新求证的总次数。 */
  reverifications: number;
}

export interface GroupRecoveryResult {
  /** 'recovered' 表示全部分区都取得了通过校验的首次读取。 */
  kind: 'recovered' | 'failed';
  /** 与输入顺序一致；失败时已核验分区的批次仍然保留在这里。 */
  partitions: PartitionRecoveryResult[];
  stats: GroupRecoveryStats;
}

const DEFAULT_MAX_ATTEMPTS = 8;

/**
 * 按组恢复：每个分区独立执行 `recoverPosition` + `resumeConsumption`。
 *
 * 语义：
 * - 首次读取一律使用该分区恢复证明中的日志凭证（token）发起 fetch；
 * - 首次读取遇到凭证变化（`TokenMismatchError`）或保留起点前移（`RetentionError`）时，
 *   **只重新求证该分区**，并沿用该分区剩余的查询预算；其他分区已核验的批次原样保留；
 * - 全部分区都取得通过校验的首次读取后才返回；任一分区最终需要重置或无法确定时，
 *   返回该分区及原因，同时保留其他分区已核验的批次；
 * - 按输入顺序逐个推进分区：前面的分区先完成首次读取，后面的分区即使在同一时刻换主，
 *   也不影响前面已核验的批次（重试只发生在该分区自己的求证轮次里）。
 */
export async function recoverGroup(
  specs: readonly PartitionRecoverySpec[],
  options: GroupRecoveryOptions = {},
): Promise<GroupRecoveryResult> {
  const defaultMaxAttempts = options.maxAttemptsPerPartition ?? DEFAULT_MAX_ATTEMPTS;
  validateGroupSpecs(specs, defaultMaxAttempts);

  const partitions: PartitionRecoveryResult[] = [];
  for (const spec of specs) {
    partitions.push(await recoverPartition(spec, defaultMaxAttempts));
  }

  const recoveredPartitions = partitions.filter(
    (p): p is PartitionRecoveredResult => p.kind === 'recovered',
  ).length;

  const stats: GroupRecoveryStats = attachSnapshot(
    {
      partitionCount: partitions.length,
      recoveredPartitions,
      failedPartitions: partitions.length - recoveredPartitions,
      get epochQueries() {
        return partitions.reduce((sum, p) => sum + p.stats.epochQueries, 0);
      },
      get rounds() {
        return partitions.reduce((sum, p) => sum + p.stats.rounds, 0);
      },
      get discardedLateReplies() {
        return partitions.reduce((sum, p) => sum + p.stats.discardedLateReplies, 0);
      },
      get reverifications() {
        return partitions.reduce((sum, p) => sum + (p.attempts - 1), 0);
      },
    },
    () => ({
      partitionCount: partitions.length,
      recoveredPartitions,
      failedPartitions: partitions.length - recoveredPartitions,
      epochQueries: partitions.reduce((sum, p) => sum + p.stats.epochQueries, 0),
      rounds: partitions.reduce((sum, p) => sum + p.stats.rounds, 0),
      discardedLateReplies: partitions.reduce(
        (sum, p) => sum + p.stats.discardedLateReplies,
        0,
      ),
      reverifications: partitions.reduce((sum, p) => sum + (p.attempts - 1), 0),
    }),
  );

  return {
    kind: recoveredPartitions === partitions.length ? 'recovered' : 'failed',
    partitions,
    stats,
  };
}

async function recoverPartition(
  spec: PartitionRecoverySpec,
  defaultMaxAttempts: number,
): Promise<PartitionRecoveryResult> {
  const maxAttempts = spec.maxAttempts ?? defaultMaxAttempts;
  const attemptStats: RecoveryStats[] = [];
  // 对每轮 recoverPosition 的统计做实时求和：结果返回后才落地的迟到回包
  // 仍会计入对应轮次的 discardedLateReplies，而不会覆盖任何已核验批次。
  const stats = cumulativeStats(attemptStats);
  let remainingBudget = spec.queryBudget;
  let attempts = 0;

  for (;;) {
    if (attempts >= maxAttempts) {
      return {
        partition: spec.partition,
        kind: 'undetermined',
        reason: 'token-unstable',
        detail:
          `partition ${spec.partition} still saw a log token change after ` +
          `${maxAttempts} first-read attempts; recovery cannot converge`,
        stats,
        attempts,
      };
    }
    attempts += 1;

    const recovery = await recoverPosition(spec.store, spec.adapter, {
      queryBudget: remainingBudget,
      ...(spec.maxRounds === undefined ? {} : { maxRounds: spec.maxRounds }),
    });
    attemptStats.push(recovery.stats);
    remainingBudget -= recovery.stats.epochQueries;

    const outcome = recovery.outcome;
    if (outcome.kind !== 'recovered') {
      return {
        partition: spec.partition,
        kind: outcome.kind,
        reason: outcome.reason,
        detail: outcome.detail,
        stats,
        attempts,
      };
    }

    let batch: FetchBatch;
    try {
      batch = await resumeConsumption(spec.adapter, recovery);
    } catch (err) {
      if (err instanceof TokenMismatchError || err instanceof RetentionError) {
        // 只重新求证本分区：票据未推进，沿用剩余查询预算。
        continue;
      }
      throw err;
    }

    if (batch.token !== outcome.token) {
      // 适配器没有把批次绑定回恢复证明的凭证：按凭证变化处理，重新求证。
      continue;
    }

    return {
      partition: spec.partition,
      kind: 'recovered',
      outcome,
      batch,
      stats,
      attempts,
    };
  }
}

function cumulativeStats(sources: RecoveryStats[]): RecoveryStats {
  const total = (pick: (s: RecoveryStats) => number): number =>
    sources.reduce((sum, s) => sum + pick(s), 0);
  return attachSnapshot(
    {
      get epochQueries() {
        return total((s) => s.epochQueries);
      },
      get rounds() {
        return total((s) => s.rounds);
      },
      get discardedLateReplies() {
        return total((s) => s.discardedLateReplies);
      },
    },
    () => ({
      epochQueries: total((s) => s.epochQueries),
      rounds: total((s) => s.rounds),
      discardedLateReplies: total((s) => s.discardedLateReplies),
    }),
  );
}

/**
 * 给实时求和的统计对象挂一个不可枚举的 `toJSON`：
 * 序列化（JSON.stringify / console.log）得到当前数值快照，而
 * 直接属性访问仍反映迟到回包落地后的最新累计。
 */
function attachSnapshot<T extends object>(
  stats: T,
  snapshot: () => Record<string, number>,
): T {
  Object.defineProperty(stats, 'toJSON', {
    value: snapshot,
    enumerable: false,
    configurable: true,
  });
  return stats;
}

function validateGroupSpecs(
  specs: readonly PartitionRecoverySpec[],
  defaultMaxAttempts: number,
): void {
  if (!Number.isInteger(defaultMaxAttempts) || defaultMaxAttempts < 1) {
    throw new TypeError('maxAttemptsPerPartition must be a positive integer');
  }
  const seen = new Set<string>();
  for (const spec of specs) {
    if (typeof spec.partition !== 'string' || spec.partition.length === 0) {
      throw new TypeError('partition must be a non-empty string');
    }
    if (seen.has(spec.partition)) {
      throw new TypeError(`duplicate partition ${spec.partition}`);
    }
    seen.add(spec.partition);
    if (!Number.isInteger(spec.queryBudget) || spec.queryBudget < 0) {
      throw new TypeError(
        `partition ${spec.partition}: queryBudget must be a non-negative integer`,
      );
    }
    if (
      spec.maxAttempts !== undefined &&
      (!Number.isInteger(spec.maxAttempts) || spec.maxAttempts < 1)
    ) {
      throw new TypeError(
        `partition ${spec.partition}: maxAttempts must be a positive integer`,
      );
    }
  }
}
