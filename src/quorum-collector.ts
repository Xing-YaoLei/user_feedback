/**
 * 结果汇集器（quorum result collector）。
 *
 * 规则要点：
 * - 输入固定副本（各自属于一个故障域）、严格多数阈值、最少故障域数、并发上限与总期限。
 * - 单阶段适配器返回 { version, bytes }；每个副本仅接纳第一份完整终态，迟到/畸形/重复投递一律忽略或记为失败。
 * - 两阶段适配器（TwoPhaseReplicaAdapter）先返回 { version, digest } 摘要，再按需要取回完整字节：
 *   - 摘要只用于判定哪些候选组“仍有机会”达到阈值与故障域条件，并据此决定是否值得占用名额取回正文；
 *   - 实际计票仍要求版本与正文核验通过（正文版本与摘要一致，且摘要 digest 与正文计算结果一致）；
 *   - 核验通过后按“同版本且逐字节相同”的正文归组，未通过核验的副本记为失败。
 * - 某组副本数达到阈值且覆盖足够故障域时才成功；数量够但故障域不够时只是候选组，继续等待其他地域的证据。
 * - 未达到条件的较高版本不能覆盖已经满足条件的组：结果只选定一次。
 * - 副本按给定顺序启动；一个尝试（单阶段尝试、摘要尝试或取回尝试）实际退出（resolve/reject）后才释放并发名额。
 * - 两个阶段共用同一并发上限与同一总期限。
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

/** 第一阶段返回的内容摘要：版本 + 正文承诺（digest），不含完整字节。 */
export interface ReplicaSummary {
  readonly version: number;
  readonly digest: Uint8Array;
}

/** 第二阶段按摘要取回的完整正文。 */
export interface ReplicaBody {
  readonly version: number;
  readonly bytes: Uint8Array;
}

export type ReplicaAdapter = (
  replica: ReplicaSpec,
  signal: AbortSignal,
) => Promise<ReplicaResult>;

/**
 * 两阶段适配器：
 * - fetchSummary：第一阶段，只传输版本与内容摘要，不占满传输名额；
 * - fetchBody：第二阶段，按摘要取回完整字节（仅对仍有机会成组的候选发起）；
 * - computeDigest：对取回的正文计算摘要，用于与承诺 digest 逐字节核验。
 */
export interface TwoPhaseReplicaAdapter {
  fetchSummary(
    replica: ReplicaSpec,
    signal: AbortSignal,
  ): Promise<ReplicaSummary>;
  fetchBody(
    replica: ReplicaSpec,
    summary: ReplicaSummary,
    signal: AbortSignal,
  ): Promise<ReplicaBody>;
  computeDigest(bytes: Uint8Array): Uint8Array;
}

export interface CollectorOptions {
  /** 固定副本列表，启动顺序即数组顺序。 */
  readonly replicas: readonly ReplicaSpec[];
  /** 严格多数阈值：一组需要的最少副本数。 */
  readonly majorityThreshold: number;
  /** 一组需要覆盖的最少故障域数。 */
  readonly minFaultDomains: number;
  /** 并发上限：同时在途的最大尝试数（两个阶段共用）。 */
  readonly concurrencyLimit: number;
  /** 总期限（毫秒），从创建汇集器起算（两个阶段共用）。 */
  readonly deadlineMs: number;
  /** 单阶段适配器：直接返回完整终态。与 twoPhaseAdapter 二选一。 */
  readonly adapter?: ReplicaAdapter;
  /** 两阶段适配器：先摘要、后按需要取回正文。与 adapter 二选一。 */
  readonly twoPhaseAdapter?: TwoPhaseReplicaAdapter;
}

export interface GroupSnapshot {
  readonly version: number;
  readonly bytes: Uint8Array;
  readonly replicaIds: readonly string[];
  readonly faultDomains: readonly string[];
}

/** 摘要候选组快照：由 (version, digest) 标识，仅用于判断机会，不计票。 */
export interface SummaryGroupSnapshot {
  readonly version: number;
  readonly digest: Uint8Array;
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
  /** 两阶段：已收到合法摘要的副本数；单阶段恒为 0。 */
  readonly summariesReceived: number;
  /** 两阶段：正文取回尝试的累计发起次数；单阶段恒为 0。 */
  readonly bodyFetchesStarted: number;
  /** 两阶段：取回正文与摘要承诺不符（版本或 digest）的副本数；单阶段恒为 0。 */
  readonly mismatches: number;
}

export interface CollectorHandle {
  /** 只 settle 一次的最终结果。 */
  readonly outcome: Promise<Outcome>;
  /** 取消：选定 cancelled 结果，停止新尝试并中止在途操作。幂等。 */
  cancel(): void;
  /** 查询进度与后台清理状态。 */
  status(): CollectorStatus;
  /** 当前已核验的正文组快照（单阶段下即结果组；两阶段下只含核验通过的组）。 */
  groups(): GroupSnapshot[];
  /** 两阶段下的摘要候选组快照（单阶段下恒为空数组）。摘要组只用于判断机会，不计票。 */
  summaryGroups(): SummaryGroupSnapshot[];
  /** 等待所有在途尝试退出（结果选定后才会 resolve）。 */
  whenIdle(): Promise<void>;
}

interface MutableGroup {
  readonly version: number;
  readonly bytes: Uint8Array;
  readonly replicaIds: string[];
  readonly faultDomains: Set<string>;
}

interface MutableSummaryGroup {
  readonly version: number;
  readonly digest: Uint8Array;
  readonly replicaIds: string[];
  readonly faultDomains: Set<string>;
}

/** 两阶段下每个副本的生命周期状态。 */
type ReplicaPhase =
  | 'idle' // 尚未发起摘要尝试
  | 'summary' // 摘要尝试在途
  | 'awaiting-body' // 摘要已接纳，等待发起正文取回
  | 'body' // 正文取回尝试在途
  | 'verified' // 正文核验通过并已计入正文组（终态）
  | 'failed'; // 崩溃 / 拒绝 / 畸形 / 核验不符（终态）

type AttemptExit =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown };

function bytesKey(prefix: string, bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return `${prefix}:${hex}`;
}

function groupKey(version: number, bytes: Uint8Array): string {
  return bytesKey(String(version), bytes);
}

function summaryKey(version: number, digest: Uint8Array): string {
  return bytesKey(`${String(version)}|summary`, digest);
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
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

/** 合法摘要：version 为有限数值、digest 为非空 Uint8Array。 */
function isSummaryResult(value: unknown): value is ReplicaSummary {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { version?: unknown; digest?: unknown };
  return (
    typeof candidate.version === 'number' &&
    Number.isFinite(candidate.version) &&
    candidate.digest instanceof Uint8Array &&
    candidate.digest.length > 0
  );
}

function isTwoPhaseAdapter(
  value: TwoPhaseReplicaAdapter,
): value is TwoPhaseReplicaAdapter {
  return (
    typeof value.fetchSummary === 'function' &&
    typeof value.fetchBody === 'function' &&
    typeof value.computeDigest === 'function'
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
  private readonly replicaById: Map<string, ReplicaSpec>;
  private readonly threshold: number;
  private readonly minDomains: number;
  private readonly limit: number;
  private readonly singleAdapter: ReplicaAdapter | null;
  private readonly twoPhaseAdapter: TwoPhaseReplicaAdapter | null;

  // 单阶段调度
  private nextIndex = 0;
  private inFlightCount = 0;

  // 正文组（单阶段结果组；两阶段下只含核验通过的组）
  private readonly groupMap = new Map<string, MutableGroup>();
  private readonly accepted = new Set<string>();
  private readonly failed = new Set<string>();

  // 两阶段专用状态
  private readonly phases = new Map<string, ReplicaPhase>();
  private readonly summaryMap = new Map<string, ReplicaSummary>();
  private readonly summaryGroupMap = new Map<string, MutableSummaryGroup>();
  private bodyFetchesStarted = 0;
  private mismatches = 0;

  // 同一副本可能先后存在多个尝试（摘要 -> 取回），且前一个尝试退出前新尝试不会启动；
  // 但不同副本的退出顺序交错，因此用 Set 跟踪所有在途尝试的控制器，避免按 id 互相覆盖。
  private readonly activeControllers = new Set<AbortController>();
  // 在途正文取回尝试的控制器（按副本 id），便于在候选组失去机会时主动中止、腾出共享名额。
  private readonly bodyControllers = new Map<string, AbortController>();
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
      twoPhaseAdapter,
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
    if (adapter === undefined && twoPhaseAdapter === undefined) {
      throw new TypeError('either adapter or twoPhaseAdapter must be provided');
    }
    if (adapter !== undefined && twoPhaseAdapter !== undefined) {
      throw new TypeError('adapter and twoPhaseAdapter are mutually exclusive');
    }
    if (adapter !== undefined && typeof adapter !== 'function') {
      throw new TypeError('adapter must be a function');
    }
    if (twoPhaseAdapter !== undefined && !isTwoPhaseAdapter(twoPhaseAdapter)) {
      throw new TypeError(
        'twoPhaseAdapter needs fetchSummary, fetchBody and computeDigest functions',
      );
    }

    this.replicas = replicas;
    this.replicaById = new Map(replicas.map((replica) => [replica.id, replica]));
    this.threshold = majorityThreshold;
    this.minDomains = minFaultDomains;
    this.limit = concurrencyLimit;
    this.singleAdapter = adapter ?? null;
    this.twoPhaseAdapter = twoPhaseAdapter ?? null;

    if (this.twoPhaseAdapter !== null) {
      for (const replica of replicas) this.phases.set(replica.id, 'idle');
    }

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

  summaryGroups(): SummaryGroupSnapshot[] {
    return [...this.summaryGroupMap.values()].map((group) => ({
      version: group.version,
      digest: group.digest,
      replicaIds: [...group.replicaIds],
      faultDomains: [...group.faultDomains],
    }));
  }

  status(): CollectorStatus {
    const twoPhase = this.twoPhaseAdapter !== null;
    let summariesReceived = 0;
    if (twoPhase) {
      for (const phase of this.phases.values()) {
        if (phase === 'awaiting-body' || phase === 'body' || phase === 'verified') {
          summariesReceived += 1;
        }
      }
    }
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
      summariesReceived,
      bodyFetchesStarted: this.bodyFetchesStarted,
      mismatches: this.mismatches,
    };
  }

  /**
   * 按给定顺序启动尝试，直到达到并发上限。
   * 两阶段下优先为仍有机会的候选组发起正文取回（避免无用的大对象传输），
   * 再按副本顺序启动尚未发出的摘要尝试；两类尝试共用同一并发名额。
   */
  private pump(): void {
    if (this.settledOutcome !== null) return;
    // 先回收已确定无望的在途正文取回，腾出的共享名额可用于摘要或仍有机会的取回。
    this.abortHopelessBodyFetches();
    while (this.inFlightCount < this.limit) {
      if (this.twoPhaseAdapter !== null) {
        const bodyReplica = this.pickBodyFetch();
        if (bodyReplica !== null) {
          this.startBodyAttempt(bodyReplica);
          continue;
        }
        const next = this.nextIdleReplica();
        if (next === null) break;
        this.startSummaryAttempt(next);
      } else {
        if (this.nextIndex >= this.replicas.length) break;
        const replica = this.replicas[this.nextIndex];
        this.nextIndex += 1;
        this.startSingleAttempt(replica);
      }
    }
  }

  private nextIdleReplica(): ReplicaSpec | null {
    while (this.nextIndex < this.replicas.length) {
      const replica = this.replicas[this.nextIndex];
      this.nextIndex += 1;
      if (this.phases.get(replica.id) === 'idle') return replica;
    }
    return null;
  }

  /** 选出一个摘要已接纳、所属候选组仍有机会成组、且尚未取回正文的副本。 */
  private pickBodyFetch(): ReplicaSpec | null {
    for (const replica of this.replicas) {
      if (this.phases.get(replica.id) !== 'awaiting-body') continue;
      const summary = this.summaryMap.get(replica.id);
      if (summary === undefined) continue;
      const key = summaryKey(summary.version, summary.digest);
      const group = this.summaryGroupMap.get(key);
      if (group !== undefined && this.summaryGroupViable(group)) {
        return replica;
      }
    }
    return null;
  }

  /** 通用尝试启动：占用一个并发名额，直到返回的 promise 实际退出才释放。 */
  private launchAttempt(
    replica: ReplicaSpec,
    work: (signal: AbortSignal) => Promise<unknown>,
    onExit: (controller: AbortController, exit: AttemptExit) => void,
  ): AbortController {
    const controller = new AbortController();
    this.activeControllers.add(controller);
    this.inFlightCount += 1;
    let promise: Promise<unknown>;
    try {
      promise = Promise.resolve(work(controller.signal));
    } catch (error) {
      promise = Promise.reject(error);
    }
    promise.then(
      (value) => onExit(controller, { ok: true, value }),
      (error) => onExit(controller, { ok: false, error }),
    );
    return controller;
  }

  private startSingleAttempt(replica: ReplicaSpec): void {
    const adapter = this.singleAdapter;
    if (adapter === null) return;
    this.launchAttempt(
      replica,
      (signal) => adapter(replica, signal),
      (controller, exit) => this.onSingleExit(replica, controller, exit),
    );
  }

  private startSummaryAttempt(replica: ReplicaSpec): void {
    const adapter = this.twoPhaseAdapter;
    if (adapter === null) return;
    this.phases.set(replica.id, 'summary');
    this.launchAttempt(
      replica,
      (signal) => adapter.fetchSummary(replica, signal),
      (controller, exit) => this.onSummaryExit(replica, controller, exit),
    );
  }

  private startBodyAttempt(replica: ReplicaSpec): void {
    const adapter = this.twoPhaseAdapter;
    const summary = this.summaryMap.get(replica.id);
    if (adapter === null || summary === undefined) return;
    this.phases.set(replica.id, 'body');
    this.bodyFetchesStarted += 1;
    const controller = this.launchAttempt(
      replica,
      (signal) => adapter.fetchBody(replica, summary, signal),
      (ctrl, exit) => this.onBodyExit(replica, ctrl, exit),
    );
    this.bodyControllers.set(replica.id, controller);
  }

  /**
   * 主动中止候选组已确定无望的在途正文取回：
   * 这些副本不再可能凑出仲裁，继续占用传输名额只会挤占仍有机会的尝试。
   * 中止只发信号；名额仍要等该取回尝试实际退出（onBodyExit）才释放。
   */
  private abortHopelessBodyFetches(): void {
    if (this.twoPhaseAdapter === null) return;
    for (const [replicaId, controller] of this.bodyControllers) {
      if (controller.signal.aborted) continue;
      const summary = this.summaryMap.get(replicaId);
      if (summary === undefined) continue;
      const group = this.summaryGroupMap.get(summaryKey(summary.version, summary.digest));
      if (group !== undefined && !this.summaryGroupViable(group)) {
        controller.abort();
      }
    }
  }

  private dropController(controller: AbortController): void {
    this.activeControllers.delete(controller);
  }

  private onSingleExit(
    replica: ReplicaSpec,
    controller: AbortController,
    exit: AttemptExit,
  ): void {
    this.dropController(controller);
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

  private onSummaryExit(
    replica: ReplicaSpec,
    controller: AbortController,
    exit: AttemptExit,
  ): void {
    this.dropController(controller);
    this.inFlightCount -= 1;

    if (this.settledOutcome === null) {
      if (!exit.ok || !isSummaryResult(exit.value)) {
        // 摘要阶段崩溃 / 拒绝 / 畸形：该副本失败，不再能贡献任何证据。
        this.markFailed(replica.id);
      } else if (this.phases.get(replica.id) === 'summary') {
        // 接纳摘要：进入候选组，但不计票。
        this.summaryMap.set(replica.id, exit.value);
        this.phases.set(replica.id, 'awaiting-body');
        this.addToSummaryGroup(replica, exit.value);
      }
      if (this.settledOutcome === null) {
        this.checkImpossibility();
        this.pump();
      }
    }
    this.maybeResolveIdle();
  }

  private onBodyExit(
    replica: ReplicaSpec,
    controller: AbortController,
    exit: AttemptExit,
  ): void {
    this.dropController(controller);
    if (this.bodyControllers.get(replica.id) === controller) {
      this.bodyControllers.delete(replica.id);
    }
    this.inFlightCount -= 1;

    if (this.settledOutcome === null) {
      const adapter = this.twoPhaseAdapter;
      const summary = this.summaryMap.get(replica.id);
      const verified =
        adapter !== null &&
        summary !== undefined &&
        exit.ok &&
        isCompleteResult(exit.value) &&
        exit.value.version === summary.version &&
        bytesEqual(adapter.computeDigest(exit.value.bytes), summary.digest);

      if (!verified) {
        // 取回失败 / 畸形，或正文与承诺不符（版本或 digest）：该副本失败。
        if (this.phases.get(replica.id) === 'body') this.mismatches += 1;
        this.markFailed(replica.id);
      } else if (this.phases.get(replica.id) === 'body' && !this.accepted.has(replica.id)) {
        // 实际计票：版本与正文核验通过后，才按正文一致性归组。
        this.phases.set(replica.id, 'verified');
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
    this.maybeResolveIdle();
  }

  private markFailed(replicaId: string): void {
    this.failed.add(replicaId);
    this.phases.set(replicaId, 'failed');
    this.summaryMap.delete(replicaId);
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

  private addToSummaryGroup(
    replica: ReplicaSpec,
    summary: ReplicaSummary,
  ): MutableSummaryGroup {
    const key = summaryKey(summary.version, summary.digest);
    let group = this.summaryGroupMap.get(key);
    if (group === undefined) {
      group = {
        version: summary.version,
        digest: summary.digest,
        replicaIds: [],
        faultDomains: new Set<string>(),
      };
      this.summaryGroupMap.set(key, group);
    }
    group.replicaIds.push(replica.id);
    group.faultDomains.add(replica.faultDomain);
    return group;
  }

  /**
   * 两阶段提前失败判定（基于摘要，不含正文内容）：
   * - 每个摘要候选组，只有当其现有成员加上所有“未知副本”（摘要未完成或未启动）
   *   仍能凑齐数量阈值，且故障域并集仍能覆盖最少故障域时，才有机会成功；
   * - 尚未出现的新组要求所有未知副本一致才可能成组；
   * - 全部候选组与假想新组都无望时，才提前失败（no-quorum）。
   */
  private checkImpossibility(): void {
    if (this.settledOutcome !== null) return;

    if (this.twoPhaseAdapter === null) {
      this.checkSinglePhaseImpossibility();
      return;
    }

    const unknown: ReplicaSpec[] = [];
    for (const replica of this.replicas) {
      const phase = this.phases.get(replica.id);
      if (phase === 'idle' || phase === 'summary') unknown.push(replica);
    }
    const unknownDomains = new Set<string>();
    for (const replica of unknown) unknownDomains.add(replica.faultDomain);

    for (const group of this.summaryGroupMap.values()) {
      if (this.summaryGroupViable(group, unknown, unknownDomains)) return;
    }
    if (unknown.length >= this.threshold && unknownDomains.size >= this.minDomains) {
      return;
    }
    this.settle({ kind: 'no-quorum', groups: this.groups() });
  }

  /**
   * 摘要候选组是否仍有机会：未知副本都可能给出同一摘要（乐观上界），
   * 而已在其他摘要组或已失败（含正文核验不符、取回崩溃）的副本不可能再加入本组。
   */
  private summaryGroupViable(
    group: MutableSummaryGroup,
    unknown?: ReplicaSpec[],
    unknownDomains?: Set<string>,
  ): boolean {
    let unknownReplicas = unknown;
    let domains = unknownDomains;
    if (unknownReplicas === undefined || domains === undefined) {
      unknownReplicas = [];
      domains = new Set<string>();
      for (const replica of this.replicas) {
        const phase = this.phases.get(replica.id);
        if (phase === 'idle' || phase === 'summary') {
          unknownReplicas.push(replica);
          domains.add(replica.faultDomain);
        }
      }
    }
    // 只统计仍存活的候选成员：取回正文失败 / 与承诺不符的副本不再可能贡献本组。
    let liveMembers = 0;
    const liveDomains = new Set<string>();
    for (const replicaId of group.replicaIds) {
      if (this.failed.has(replicaId)) continue;
      liveMembers += 1;
      const replica = this.replicaById.get(replicaId);
      if (replica !== undefined) liveDomains.add(replica.faultDomain);
    }
    if (liveMembers + unknownReplicas.length < this.threshold) {
      return false;
    }
    for (const domain of domains) liveDomains.add(domain);
    return liveDomains.size >= this.minDomains;
  }

  /**
   * 单阶段提前失败判定：对所有已有组，以及“所有剩余副本一致投出一个新组”的假想组，
   * 若用未完成及未启动副本都凑不出合法仲裁（数量阈值 + 故障域覆盖），才判定无法形成仲裁。
   */
  private checkSinglePhaseImpossibility(): void {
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
    for (const controller of this.activeControllers) {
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
