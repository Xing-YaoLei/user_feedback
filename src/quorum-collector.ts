/**
 * 结果汇集器（quorum result collector）。
 *
 * 规则要点：
 * - 输入固定副本（各自属于一个故障域）、严格多数阈值、最少故障域数、并发上限与总期限。
 * - 适配器返回 { version, bytes }；每个副本仅接纳第一份完整终态，迟到/畸形/重复投递一律忽略或记为失败。
 * - 只有同版本且逐字节相同的结果才归入一组。
 * - 某组副本数达到阈值且覆盖足够故障域时才成功；数量够但故障域不够时只是候选组，继续等待其他地域的证据。
 * - 未达到条件的较高版本不能覆盖已经满足条件的组：结果只选定一次。
 * - 副本按给定顺序启动；一个尝试实际退出（resolve/reject）后才释放并发名额。
 * - 少数派结果不一致时继续收集；只有当所有已有组以及尚未出现的新组，
 *   都无法再用未完成及未启动副本凑出合法仲裁时，才提前失败。
 * - 成功 / 确定无法仲裁 / 取消 / 总期限只选定一次结果；选定后停止新尝试、取消在途操作，
 *   后台清理进度可通过 status() / whenIdle() 查询。
 */

export interface ReplicaSpec {
  readonly id: string;
  readonly faultDomain: string;
}

export interface ReplicaResult {
  readonly version: number;
  readonly bytes: Uint8Array;
}

export type ReplicaAdapter = (
  replica: ReplicaSpec,
  signal: AbortSignal,
) => Promise<ReplicaResult>;

export interface CollectorOptions {
  /** 固定副本列表，启动顺序即数组顺序。 */
  readonly replicas: readonly ReplicaSpec[];
  /** 严格多数阈值：一组需要的最少副本数。 */
  readonly majorityThreshold: number;
  /** 一组需要覆盖的最少故障域数。 */
  readonly minFaultDomains: number;
  /** 并发上限：同时在途的最大尝试数。 */
  readonly concurrencyLimit: number;
  /** 总期限（毫秒），从创建汇集器起算。 */
  readonly deadlineMs: number;
  readonly adapter: ReplicaAdapter;
}

export interface GroupSnapshot {
  readonly version: number;
  readonly bytes: Uint8Array;
  readonly replicaIds: readonly string[];
  readonly faultDomains: readonly string[];
}

export type Outcome =
  | {
      readonly kind: 'success';
      readonly version: number;
      readonly bytes: Uint8Array;
      readonly replicaIds: readonly string[];
      readonly faultDomains: readonly string[];
    }
  | { readonly kind: 'no-quorum'; readonly groups: readonly GroupSnapshot[] }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'deadline' };

export interface CollectorStatus {
  readonly settled: boolean;
  readonly outcomeKind: Outcome['kind'] | null;
  readonly total: number;
  readonly started: number;
  readonly pending: number;
  readonly inFlight: number;
  readonly accepted: number;
  readonly failed: number;
  /** 结果已选定且所有在途尝试均已退出（后台清理完成）。 */
  readonly cleanupDone: boolean;
}

export interface CollectorHandle {
  /** 只 settle 一次的最终结果。 */
  readonly outcome: Promise<Outcome>;
  /** 取消：选定 cancelled 结果，停止新尝试并中止在途操作。幂等。 */
  cancel(): void;
  /** 查询进度与后台清理状态。 */
  status(): CollectorStatus;
  /** 当前各组快照。 */
  groups(): GroupSnapshot[];
  /** 等待所有在途尝试退出（结果选定后才会 resolve）。 */
  whenIdle(): Promise<void>;
}

interface MutableGroup {
  readonly version: number;
  readonly bytes: Uint8Array;
  readonly replicaIds: string[];
  readonly faultDomains: Set<string>;
}

type AttemptExit =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown };

function groupKey(version: number, bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return `${String(version)}:${hex}`;
}

/** 完整终态：version 为有限数值、bytes 为 Uint8Array。 */
function isCompleteResult(value: unknown): value is ReplicaResult {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { version?: unknown; bytes?: unknown };
  return (
    typeof candidate.version === 'number' &&
    Number.isFinite(candidate.version) &&
    candidate.bytes instanceof Uint8Array
  );
}

function requirePositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${String(value)}`);
  }
}

class QuorumCollector implements CollectorHandle {
  readonly outcome: Promise<Outcome>;

  private readonly replicas: readonly ReplicaSpec[];
  private readonly threshold: number;
  private readonly minDomains: number;
  private readonly limit: number;
  private readonly adapter: ReplicaAdapter;

  private nextIndex = 0;
  private inFlightCount = 0;
  private readonly groupMap = new Map<string, MutableGroup>();
  private readonly accepted = new Set<string>();
  private readonly failed = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private settledOutcome: Outcome | null = null;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;

  private resolveOutcome!: (outcome: Outcome) => void;
  private resolveIdle!: () => void;
  private idleResolved = false;
  private readonly idle: Promise<void>;

  constructor(options: CollectorOptions) {
    const {
      replicas,
      majorityThreshold,
      minFaultDomains,
      concurrencyLimit,
      deadlineMs,
      adapter,
    } = options;

    if (!Array.isArray(replicas) || replicas.length === 0) {
      throw new TypeError('replicas must be a non-empty array');
    }
    const ids = new Set<string>();
    for (const replica of replicas) {
      if (!replica || typeof replica.id !== 'string' || replica.id.length === 0) {
        throw new TypeError('each replica needs a non-empty string id');
      }
      if (typeof replica.faultDomain !== 'string' || replica.faultDomain.length === 0) {
        throw new TypeError(`replica ${replica.id} needs a non-empty faultDomain`);
      }
      if (ids.has(replica.id)) {
        throw new TypeError(`duplicate replica id: ${replica.id}`);
      }
      ids.add(replica.id);
    }
    requirePositiveInteger('majorityThreshold', majorityThreshold);
    requirePositiveInteger('minFaultDomains', minFaultDomains);
    requirePositiveInteger('concurrencyLimit', concurrencyLimit);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
      throw new RangeError('deadlineMs must be a positive finite number');
    }
    if (typeof adapter !== 'function') {
      throw new TypeError('adapter must be a function');
    }

    this.replicas = replicas;
    this.threshold = majorityThreshold;
    this.minDomains = minFaultDomains;
    this.limit = concurrencyLimit;
    this.adapter = adapter;

    this.outcome = new Promise<Outcome>((resolve) => {
      this.resolveOutcome = resolve;
    });
    this.idle = new Promise<void>((resolve) => {
      this.resolveIdle = resolve;
    });

    this.deadlineTimer = setTimeout(() => {
      this.deadlineTimer = null;
      this.settle({ kind: 'deadline' });
    }, deadlineMs);

    this.pump();
    // 若从起点就不可能凑出合法仲裁（如阈值超过副本总数），立即失败而不是空等期限。
    this.checkImpossibility();
  }

  cancel(): void {
    this.settle({ kind: 'cancelled' });
  }

  whenIdle(): Promise<void> {
    return this.idle;
  }

  groups(): GroupSnapshot[] {
    return [...this.groupMap.values()].map((group) => ({
      version: group.version,
      bytes: group.bytes,
      replicaIds: [...group.replicaIds],
      faultDomains: [...group.faultDomains],
    }));
  }

  status(): CollectorStatus {
    return {
      settled: this.settledOutcome !== null,
      outcomeKind: this.settledOutcome === null ? null : this.settledOutcome.kind,
      total: this.replicas.length,
      started: this.nextIndex,
      pending: this.replicas.length - this.nextIndex,
      inFlight: this.inFlightCount,
      accepted: this.accepted.size,
      failed: this.failed.size,
      cleanupDone: this.settledOutcome !== null && this.inFlightCount === 0,
    };
  }

  /** 按给定顺序启动副本，直到达到并发上限。 */
  private pump(): void {
    if (this.settledOutcome !== null) return;
    while (this.inFlightCount < this.limit && this.nextIndex < this.replicas.length) {
      const replica = this.replicas[this.nextIndex];
      this.nextIndex += 1;
      this.startAttempt(replica);
    }
  }

  private startAttempt(replica: ReplicaSpec): void {
    const controller = new AbortController();
    this.controllers.set(replica.id, controller);
    this.inFlightCount += 1;
    let promise: Promise<ReplicaResult>;
    try {
      promise = Promise.resolve(this.adapter(replica, controller.signal));
    } catch (error) {
      promise = Promise.reject(error);
    }
    promise.then(
      (value) => this.onAttemptExit(replica, controller, { ok: true, value }),
      (error) => this.onAttemptExit(replica, controller, { ok: false, error }),
    );
  }

  /** 尝试实际退出：此时才释放并发名额。 */
  private onAttemptExit(
    replica: ReplicaSpec,
    controller: AbortController,
    exit: AttemptExit,
  ): void {
    if (this.controllers.get(replica.id) === controller) {
      this.controllers.delete(replica.id);
    }
    this.inFlightCount -= 1;

    if (this.settledOutcome === null) {
      if (!exit.ok || !isCompleteResult(exit.value)) {
        // 崩溃、拒绝或畸形（不完整）终态：该副本记为失败，不再能贡献证据。
        this.failed.add(replica.id);
      } else if (!this.accepted.has(replica.id)) {
        // 每个副本仅接纳第一份完整终态。
        this.accepted.add(replica.id);
        const group = this.addToGroup(replica, exit.value);
        if (
          group.replicaIds.length >= this.threshold &&
          group.faultDomains.size >= this.minDomains
        ) {
          this.settle({
            kind: 'success',
            version: group.version,
            bytes: group.bytes,
            replicaIds: [...group.replicaIds],
            faultDomains: [...group.faultDomains],
          });
        }
      }
      if (this.settledOutcome === null) {
        this.checkImpossibility();
        this.pump();
      }
    }
    // 结果已选定后迟到的结果直接忽略，只更新清理进度。
    this.maybeResolveIdle();
  }

  private addToGroup(replica: ReplicaSpec, result: ReplicaResult): MutableGroup {
    const key = groupKey(result.version, result.bytes);
    let group = this.groupMap.get(key);
    if (group === undefined) {
      group = {
        version: result.version,
        bytes: result.bytes,
        replicaIds: [],
        faultDomains: new Set<string>(),
      };
      this.groupMap.set(key, group);
    }
    group.replicaIds.push(replica.id);
    group.faultDomains.add(replica.faultDomain);
    return group;
  }

  /**
   * 提前失败判定：对所有已有组，以及“所有剩余副本一致投出一个新组”的假想组，
   * 若用未完成及未启动副本都凑不出合法仲裁（数量阈值 + 故障域覆盖），才判定无法形成仲裁。
   */
  private checkImpossibility(): void {
    if (this.settledOutcome !== null) return;

    const remaining: ReplicaSpec[] = [];
    for (const replica of this.replicas) {
      if (!this.accepted.has(replica.id) && !this.failed.has(replica.id)) {
        remaining.push(replica);
      }
    }
    const remainingDomains = new Set<string>();
    for (const replica of remaining) remainingDomains.add(replica.faultDomain);

    for (const group of this.groupMap.values()) {
      if (group.replicaIds.length + remaining.length < this.threshold) continue;
      const domains = new Set<string>(group.faultDomains);
      for (const domain of remainingDomains) domains.add(domain);
      if (domains.size >= this.minDomains) return; // 该组仍可能成功
    }
    // 尚未出现的新组：全部剩余副本一致才可能成组。
    if (remaining.length >= this.threshold && remainingDomains.size >= this.minDomains) {
      return;
    }
    this.settle({ kind: 'no-quorum', groups: this.groups() });
  }

  /** 结果只选定一次：停止新尝试、取消在途操作，后台清理继续。 */
  private settle(outcome: Outcome): void {
    if (this.settledOutcome !== null) return;
    this.settledOutcome = outcome;
    if (this.deadlineTimer !== null) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
    for (const controller of this.controllers.values()) {
      controller.abort();
    }
    this.resolveOutcome(outcome);
    this.maybeResolveIdle();
  }

  private maybeResolveIdle(): void {
    if (this.idleResolved) return;
    if (this.settledOutcome !== null && this.inFlightCount === 0) {
      this.idleResolved = true;
      this.resolveIdle();
    }
  }
}

/** 创建并启动一个结果汇集器。 */
export function collectQuorum(options: CollectorOptions): CollectorHandle {
  return new QuorumCollector(options);
}
