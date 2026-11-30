/**
 * 服务网格节点健康与选路模块（按节点 × RPC 方法分别维护）。
 *
 * 模型概览：
 * - 健康状态（采样、隔离、待隔离、探测、恢复）按「节点 + RPC 方法」分别维护；
 *   同一节点上写方法被隔离时，读方法仍可保持健康并继续承接正常流量。
 * - 每次尝试先 acquire / acquireProbe 领取凭证，完成后凭凭证 report 结果；
 *   凭证绑定服务、节点、RPC 方法、节点代次与领取时的健康阶段。
 * - 远端结果（success / remote-error）按完成时刻进入该方法的滑动窗口，
 *   评分 = 远端错误数 / 有效样本数；调用方取消与本地排队超时单独计数，不进窗口；
 * - 某方法连续远端失败达到阈值 → 该方法隔离；隔离名额（按服务、跨节点跨方法计）
 *   有限，触顶后其余异常方法保持“待隔离”；
 * - 隔离期按连续隔离轮次指数退避（封顶）；到期后该方法进入一轮受控探测；
 * - 探测名额按**端点（节点）**共享：同一节点各方法的在途探测合计不得超过
 *   policy.probe.concurrency；单个方法自身的成功/失败/截止仍按方法轮次独立结算。
 * - 取消 / 本地超时的探测归还端点名额以便同端点其它方法补充；
 * - 结果按凭证所属方法、节点代次、探测阶段结算：旧代次 / 旧阶段的迟到结果只进
 *   诊断记录，不能关闭新的隔离轮次，也不占用新一轮探测名额；
 * - 隔离名额释放后，按错误率（高→低）、节点ID（小→大）、方法名（小→大）
 *   补入待隔离方法；
 * - 健康候选按地域优先级 + 节点ID 选路（仅统计所请求方法健康的节点）；
 *   无有效候选返回暂不可用；只有显式 allowDegraded 时才在该方法的待隔离节点中
 *   按失败评分 + 节点ID 稳定选择。
 *
 * 时钟由调用方注入（config.clock），所有时间推进（窗口淘汰、隔离到期、探测截止）
 * 在 acquire / acquireProbe / report / inspect / tick 时惰性求值。
 * 多个结果在同一时刻完成时，按 report 调用顺序逐个原子应用，
 * 因此状态转换与其后的选路结果彼此一致。
 */

/** 未显式传入 RPC 方法时使用的默认方法名（保证无方法维度的旧用法行为不变） */
export const DEFAULT_METHOD = 'default';

export type Outcome = 'success' | 'remote-error' | 'cancelled' | 'local-timeout';

export type NodeState = 'healthy' | 'isolated' | 'probing' | 'pending';

export interface NodeSpec {
  id: string;
  region: string;
  /** 节点代次：代次变更视为新节点，旧代次凭证的迟到结果只进诊断 */
  generation: number;
}

export interface ServiceSpec {
  /** 地域优先级，靠前优先；未列出的地域排在最后 */
  regionPriority: string[];
  nodes: NodeSpec[];
}

export interface ProbePolicy {
  /** 单个端点（节点）一轮最多并发探测数，同节点各方法共享 */
  concurrency: number;
  /** 单个方法恢复所需的累计有效成功数 */
  successThreshold: number;
  /** 单方法本轮探测的截止时长（毫秒） */
  roundMs: number;
}

export interface RouterPolicy {
  /** 滑动统计窗口（毫秒） */
  windowMs: number;
  /** 连续远端失败阈值（按方法计） */
  consecutiveFailureThreshold: number;
  /** 隔离数量上限（isolated + probing 的方法数，按服务计，跨节点跨方法） */
  maxIsolations: number;
  /** 隔离期基础时长（毫秒） */
  baseIsolationMs: number;
  /** 连续隔离轮次的退避倍率 */
  isolationBackoffFactor: number;
  /** 隔离期封顶（毫秒） */
  maxIsolationMs: number;
  probe: ProbePolicy;
}

export interface RouterConfig {
  clock: () => number;
  policy: RouterPolicy;
  services: Record<string, ServiceSpec>;
}

export type CredentialKind = 'traffic' | 'probe';

export interface Credential {
  attemptId: string;
  service: string;
  nodeId: string;
  /** 凭证所属 RPC 方法；结果按该方法结算 */
  method: string;
  /** 领取时的节点代次 */
  generation: number;
  /** 领取时该方法的健康阶段 */
  phase: number;
  kind: CredentialKind;
  /** 是否为降级选择的待隔离节点 */
  degraded: boolean;
  issuedAt: number;
}

export interface AcquireOptions {
  allowDegraded?: boolean;
  /** RPC 方法，缺省为 DEFAULT_METHOD */
  method?: string;
}

export type AcquireResult =
  | { status: 'ok'; credential: Credential }
  | { status: 'unavailable' };

export interface ProbeAcquireOptions {
  /** 只领取指定方法的探测名额；缺省时同节点任意待探测方法均可 */
  method?: string;
}

export type ProbeAcquireResult =
  | { status: 'ok'; credential: Credential }
  | { status: 'none' };

export type DiagnosticReason =
  | 'stale-phase'
  | 'stale-generation'
  | 'duplicate-report'
  | 'node-removed';

export interface DiagnosticRecord {
  at: number;
  service: string;
  nodeId: string;
  /** 凭证所属 RPC 方法 */
  method: string;
  attemptId: string;
  outcome: Outcome;
  reason: DiagnosticReason;
}

export type RouterEventType =
  | 'isolated'
  | 'pending'
  | 'probe-round-started'
  | 'probe-issued'
  | 'probe-slot-returned'
  | 'recovered'
  | 're-isolated';

export interface RouterEvent {
  at: number;
  type: RouterEventType;
  service: string;
  nodeId: string;
  /** 事件所属 RPC 方法 */
  method: string;
  /** 隔离轮次 / 探测轮次（方法维度） */
  round?: number;
  until?: number;
  deadline?: number;
  reason?: 'threshold' | 'probe-failure' | 'probe-deadline' | 'filled-from-pending';
  attemptId?: string;
}

/** 单个 RPC 方法的健康快照 */
export interface MethodSnapshot {
  method: string;
  state: NodeState;
  phase: number;
  /** 失败评分 = 窗口内远端错误 / 有效样本；无有效样本时为 0 */
  score: number;
  validSamples: number;
  remoteErrors: number;
  consecutiveFailures: number;
  cancels: number;
  localTimeouts: number;
  isolation: { round: number; until: number } | null;
  probe: {
    round: number;
    deadline: number;
    /** 本方法在途探测数 */
    inFlight: number;
    successes: number;
    /** 本方法本轮实际发放的探测数量（含取消后补充） */
    issued: number;
  } | null;
}

export interface NodeSnapshot {
  id: string;
  region: string;
  generation: number;
  /** 端点上各 RPC 方法的健康快照，按方法名排序 */
  methods: MethodSnapshot[];
  /** 端点共享探测名额：当前在途探测总数（各方法合计） */
  probeInFlight: number;
  /** 端点共享探测名额上限 */
  probeCapacity: number;

  // ---- 默认方法（DEFAULT_METHOD）的便捷镜像，保持无方法维度用法的快照形状 ----
  state: NodeState;
  phase: number;
  score: number;
  validSamples: number;
  remoteErrors: number;
  consecutiveFailures: number;
  cancels: number;
  localTimeouts: number;
  isolation: { round: number; until: number } | null;
  probe: {
    round: number;
    deadline: number;
    inFlight: number;
    successes: number;
    issued: number;
  } | null;
}

/** 单个 RPC 方法视角下的选路视图 */
export interface MethodRoute {
  method: string;
  /** 健康候选（选路顺序） */
  candidates: string[];
  /** 待隔离节点（降级选择顺序） */
  degraded: string[];
}

export interface ServiceSnapshot {
  now: number;
  /** 隔离名额占用：isolated + probing 的方法总数（跨节点跨方法） */
  isolatedCount: number;
  maxIsolations: number;
  /** 默认方法视角的健康候选（选路顺序） */
  candidates: string[];
  /** 默认方法视角的待隔离节点（降级选择顺序） */
  degraded: string[];
  /** 各 RPC 方法视角下的选路视图，按方法名排序 */
  methodRoutes: MethodRoute[];
  nodes: NodeSnapshot[];
}

interface Sample {
  t: number;
  kind: 'success' | 'remote-error';
}

interface ProbeRoundState {
  round: number;
  deadline: number;
  inFlight: number;
  successes: number;
  issued: number;
}

interface MethodEntry {
  name: string;
  state: NodeState;
  phase: number;
  samples: Sample[];
  consecutiveFailures: number;
  isolationRound: number;
  isolationUntil: number;
  probeRoundCounter: number;
  probe: ProbeRoundState | null;
  cancels: number;
  localTimeouts: number;
}

interface NodeEntry {
  id: string;
  region: string;
  generation: number;
  /** 节点级初始阶段：节点代次替换时整体 +1，作为新节点上方法的初始阶段 */
  phase: number;
  methods: Map<string, MethodEntry>;
}

interface ServiceEntry {
  regionPriority: string[];
  nodes: Map<string, NodeEntry>;
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function freshMethod(name: string, phase: number): MethodEntry {
  return {
    name,
    state: 'healthy',
    phase,
    samples: [],
    consecutiveFailures: 0,
    isolationRound: 0,
    isolationUntil: 0,
    probeRoundCounter: 0,
    probe: null,
    cancels: 0,
    localTimeouts: 0,
  };
}

function freshEntry(spec: NodeSpec, phase: number): NodeEntry {
  const node: NodeEntry = {
    id: spec.id,
    region: spec.region,
    generation: spec.generation,
    phase,
    methods: new Map(),
  };
  // 默认方法始终存在，保证无方法维度的快照/选路行为不变
  node.methods.set(DEFAULT_METHOD, freshMethod(DEFAULT_METHOD, phase));
  return node;
}

export class HealthRouter {
  #clock: () => number;
  #policy: RouterPolicy;
  #services = new Map<string, ServiceEntry>();
  #credentials = new Map<string, { credential: Credential; settled: boolean }>();
  #attemptSeq = 0;
  #events: RouterEvent[] = [];
  #diagnostics: DiagnosticRecord[] = [];

  constructor(config: RouterConfig) {
    this.#clock = config.clock;
    this.#policy = config.policy;
    for (const [name, spec] of Object.entries(config.services)) {
      const svc: ServiceEntry = {
        regionPriority: [...spec.regionPriority],
        nodes: new Map(),
      };
      for (const n of spec.nodes) svc.nodes.set(n.id, freshEntry(n, 0));
      this.#services.set(name, svc);
    }
  }

  /** 更新服务的节点集合；代次变更的节点按全新健康状态重置（含全部方法），旧凭证随之失效 */
  setNodes(service: string, nodes: NodeSpec[]): void {
    this.#advance();
    const svc = this.#requireService(service);
    const seen = new Set<string>();
    for (const spec of nodes) {
      seen.add(spec.id);
      const existing = svc.nodes.get(spec.id);
      if (existing && existing.generation === spec.generation) {
        existing.region = spec.region;
        continue;
      }
      svc.nodes.set(spec.id, freshEntry(spec, existing ? existing.phase + 1 : 0));
    }
    for (const id of [...svc.nodes.keys()]) {
      if (!seen.has(id)) svc.nodes.delete(id);
    }
    this.#fillPending(service, svc, this.#clock());
  }

  /**
   * 普通选路：仅在指定方法健康的节点中，按地域优先级 + 节点ID 选择；
   * 无健康候选且显式 allowDegraded 时，在该方法的待隔离节点中按失败评分
   * （低→高）+ 节点ID 稳定选择；否则返回暂不可用。
   */
  acquire(service: string, opts: AcquireOptions = {}): AcquireResult {
    this.#advance();
    const svc = this.#requireService(service);
    const now = this.#clock();
    const method = opts.method ?? DEFAULT_METHOD;    const healthy = [...svc.nodes.values()].filter(
      (n) => this.#method(n, method).state === 'healthy',
    );
    if (healthy.length > 0) {
      healthy.sort(
        (a, b) =>
          this.#regionRank(svc, a.region) - this.#regionRank(svc, b.region) ||
          compareId(a.id, b.id),
      );
      return this.#issue(service, healthy[0], method, 'traffic', false, now);
    }
    if (opts.allowDegraded) {
      const pending = [...svc.nodes.values()].filter(
        (n) => this.#method(n, method).state === 'pending',
      );
      if (pending.length > 0) {
        pending.sort(
          (a, b) =>
            this.#score(this.#method(a, method)).rate -
              this.#score(this.#method(b, method)).rate || compareId(a.id, b.id),
        );
        return this.#issue(service, pending[0], method, 'traffic', true, now);
      }
    }
    return { status: 'unavailable' };
  }

  /**
   * 领取一个探测名额。
   * 探测名额按端点（节点）共享：同节点各方法的在途探测合计不超过 probe.concurrency；
   * 候选为处于探测中的方法，按节点ID、方法名稳定排序；opts.method 可限定只探测指定方法。
   * 端点名额已满或无候选方法时返回 none。
   */
  acquireProbe(service: string, opts: ProbeAcquireOptions = {}): ProbeAcquireResult {
    this.#advance();
    const svc = this.#requireService(service);
    const now = this.#clock();
    const wantMethod = opts.method;
    const candidates: { node: NodeEntry; method: MethodEntry }[] = [];
    for (const node of [...svc.nodes.values()].sort((a, b) => compareId(a.id, b.id))) {
      if (this.#probeInFlight(node) >= this.#policy.probe.concurrency) continue;
      for (const method of [...node.methods.values()].sort((a, b) =>
        compareId(a.name, b.name),
      )) {
        if (method.state !== 'probing' || method.probe === null) continue;
        if (wantMethod !== undefined && method.name !== wantMethod) continue;
        candidates.push({ node, method });
      }
    }
    if (candidates.length === 0) return { status: 'none' };
    candidates.sort(
      (a, b) =>
        compareId(a.node.id, b.node.id) || compareId(a.method.name, b.method.name),
    );
    const { node, method } = candidates[0];
    const round = method.probe!;
    round.issued += 1;
    round.inFlight += 1;
    const issued = this.#issue(service, node, method.name, 'probe', false, now);
    this.#emit({
      type: 'probe-issued',
      service,
      nodeId: node.id,
      method: method.name,
      round: round.round,
      attemptId: issued.credential.attemptId,
    });
    return issued;
  }

  /** 报告一次尝试的结果。未知凭证抛错；已结算 / 旧代次 / 旧阶段的凭证只进诊断记录 */
  report(credential: Credential, outcome: Outcome): void {
    this.#advance();
    const now = this.#clock();
    const rec = this.#credentials.get(credential.attemptId);
    if (!rec) throw new Error(`unknown credential: ${credential.attemptId}`);
    const svc = this.#services.get(credential.service);
    const node = svc?.nodes.get(credential.nodeId);
    if (rec.settled) {
      this.#diag(now, credential, outcome, 'duplicate-report');
      return;
    }
    rec.settled = true;
    if (!svc || !node) {
      this.#diag(now, credential, outcome, 'node-removed');
      return;
    }
    if (node.generation !== credential.generation) {
      this.#diag(now, credential, outcome, 'stale-generation');
      return;
    }
    const method = node.methods.get(credential.method);
    if (!method || method.phase !== credential.phase) {
      this.#diag(now, credential, outcome, 'stale-phase');
      return;
    }

    switch (outcome) {
      case 'cancelled':
        method.cancels += 1;
        if (credential.kind === 'probe' && method.probe) {
          this.#returnProbeSlot(node, method, credential.service);
        }
        return;
      case 'local-timeout':
        method.localTimeouts += 1;
        if (credential.kind === 'probe' && method.probe) {
          this.#returnProbeSlot(node, method, credential.service);
        }
        return;
      case 'success':
      case 'remote-error':
        method.samples.push({ t: now, kind: outcome });
        if (credential.kind === 'probe') {
          this.#settleProbe(credential.service, svc, node, method, outcome, now);
        } else {
          this.#settleTraffic(credential.service, svc, node, method, outcome, now);
        }
        return;
    }
  }

  /** 显式推进时钟驱动的状态迁移（隔离到期开探测、探测截止重新隔离、窗口淘汰） */
  tick(): void {
    this.#advance();
  }

  inspect(service: string): ServiceSnapshot {
    this.#advance();
    const svc = this.#requireService(service);
    const now = this.#clock();
    const nodes = [...svc.nodes.values()].sort((a, b) => compareId(a.id, b.id));
    const methodNames = new Set<string>();
    for (const n of nodes) for (const name of n.methods.keys()) methodNames.add(name);
    const methodRoutes: MethodRoute[] = [...methodNames]
      .sort(compareId)
      .map((method) => {
        const healthy = nodes
          .filter((n) => this.#method(n, method).state === 'healthy')
          .sort(
            (a, b) =>
              this.#regionRank(svc, a.region) - this.#regionRank(svc, b.region) ||
              compareId(a.id, b.id),
          );
        const pending = nodes
          .filter((n) => this.#method(n, method).state === 'pending')
          .sort(
            (a, b) =>
              this.#score(this.#method(a, method)).rate -
                this.#score(this.#method(b, method)).rate || compareId(a.id, b.id),
          );
        return {
          method,
          candidates: healthy.map((n) => n.id),
          degraded: pending.map((n) => n.id),
        };
      });
    const defaultRoute =
      methodRoutes.find((r) => r.method === DEFAULT_METHOD) ??
      ({ method: DEFAULT_METHOD, candidates: [], degraded: [] } satisfies MethodRoute);
    return {
      now,
      isolatedCount: this.#isolatedCount(svc),
      maxIsolations: this.#policy.maxIsolations,
      candidates: defaultRoute.candidates,
      degraded: defaultRoute.degraded,
      methodRoutes,
      nodes: nodes.map((n) => this.#snapshot(n)),
    };
  }

  events(): RouterEvent[] {
    return this.#events.slice();
  }

  diagnostics(): DiagnosticRecord[] {
    return this.#diagnostics.slice();
  }

  // ---- 内部实现 ----

  #requireService(service: string): ServiceEntry {
    const svc = this.#services.get(service);
    if (!svc) throw new Error(`unknown service: ${service}`);
    return svc;
  }

  /** 取节点上的方法条目；方法首次出现时惰性注册为全新健康状态 */
  #method(node: NodeEntry, name: string): MethodEntry {
    let entry = node.methods.get(name);
    if (!entry) {
      entry = freshMethod(name, node.phase);
      node.methods.set(name, entry);
    }
    return entry;
  }

  #regionRank(svc: ServiceEntry, region: string): number {
    const idx = svc.regionPriority.indexOf(region);
    return idx === -1 ? svc.regionPriority.length : idx;
  }

  #score(method: MethodEntry): { rate: number; valid: number; errors: number } {
    let errors = 0;
    for (const s of method.samples) if (s.kind === 'remote-error') errors += 1;
    const valid = method.samples.length;
    return { rate: valid === 0 ? 0 : errors / valid, valid, errors };
  }

  #backoffMs(round: number): number {
    const raw = this.#policy.baseIsolationMs * this.#policy.isolationBackoffFactor ** (round - 1);
    return Math.min(raw, this.#policy.maxIsolationMs);
  }

  /** 端点共享在途探测数：同节点各方法合计 */
  #probeInFlight(node: NodeEntry): number {
    let total = 0;
    for (const m of node.methods.values()) {
      if (m.state === 'probing' && m.probe) total += m.probe.inFlight;
    }
    return total;
  }

  /** 隔离名额占用：isolated + probing 的方法总数（跨节点跨方法） */
  #isolatedCount(svc: ServiceEntry): number {
    let count = 0;
    for (const n of svc.nodes.values()) {
      for (const m of n.methods.values()) {
        if (m.state === 'isolated' || m.state === 'probing') count += 1;
      }
    }
    return count;
  }

  #advance(): void {
    const now = this.#clock();
    for (const [service, svc] of this.#services) {
      const nodes = [...svc.nodes.values()].sort((a, b) => compareId(a.id, b.id));
      for (const node of nodes) {
        const cutoff = now - this.#policy.windowMs;
        for (const method of node.methods.values()) {
          if (method.samples.length > 0) {
            method.samples = method.samples.filter((s) => s.t > cutoff);
          }
          if (method.state === 'isolated' && now >= method.isolationUntil) {
            this.#startProbeRound(service, node, method, now);
          }
          if (method.state === 'probing' && method.probe && now >= method.probe.deadline) {
            this.#reIsolate(service, node, method, now, 'probe-deadline');
          }
        }
      }
    }
  }

  #issue(
    service: string,
    node: NodeEntry,
    methodName: string,
    kind: CredentialKind,
    degraded: boolean,
    now: number,
  ): { status: 'ok'; credential: Credential } {
    const method = this.#method(node, methodName);
    const credential: Credential = {
      attemptId: `att-${++this.#attemptSeq}`,
      service,
      nodeId: node.id,
      method: method.name,
      generation: node.generation,
      phase: method.phase,
      kind,
      degraded,
      issuedAt: now,
    };
    this.#credentials.set(credential.attemptId, { credential, settled: false });
    return { status: 'ok', credential: credential };
  }

  #settleTraffic(
    service: string,
    svc: ServiceEntry,
    node: NodeEntry,
    method: MethodEntry,
    outcome: 'success' | 'remote-error',
    now: number,
  ): void {
    if (outcome === 'success') {
      method.consecutiveFailures = 0;
      return;
    }
    method.consecutiveFailures += 1;
    if (
      method.state === 'healthy' &&
      method.consecutiveFailures >= this.#policy.consecutiveFailureThreshold
    ) {
      this.#isolateOrPending(service, svc, node, method, now);
    }
  }

  #settleProbe(
    service: string,
    svc: ServiceEntry,
    node: NodeEntry,
    method: MethodEntry,
    outcome: 'success' | 'remote-error',
    now: number,
  ): void {
    const round = method.probe;
    if (!round) return;
    round.inFlight -= 1;
    if (outcome === 'remote-error') {
      // 任一远端失败 → 该方法立即重新隔离；本轮其余在途探测的凭证随之失效
      this.#reIsolate(service, node, method, now, 'probe-failure');
      return;
    }
    round.successes += 1;
    if (round.successes >= this.#policy.probe.successThreshold) {
      this.#recover(service, svc, node, method, now);
    }
  }

  #returnProbeSlot(node: NodeEntry, method: MethodEntry, service: string): void {
    const round = method.probe;
    if (!round) return;
    round.inFlight -= 1;
    this.#emit({
      type: 'probe-slot-returned',
      service,
      nodeId: node.id,
      method: method.name,
      round: round.round,
    });
  }

  #isolateOrPending(
    service: string,
    svc: ServiceEntry,
    node: NodeEntry,
    method: MethodEntry,
    now: number,
  ): void {
    if (this.#isolatedCount(svc) < this.#policy.maxIsolations) {
      method.isolationRound = 1;
      method.state = 'isolated';
      method.phase += 1;
      method.isolationUntil = now + this.#backoffMs(1);
      this.#emit({
        type: 'isolated',
        service,
        nodeId: node.id,
        method: method.name,
        round: 1,
        until: method.isolationUntil,
        reason: 'threshold',
      });
    } else {
      method.state = 'pending';
      method.phase += 1;
      this.#emit({
        type: 'pending',
        service,
        nodeId: node.id,
        method: method.name,
      });
    }
  }

  #startProbeRound(
    service: string,
    node: NodeEntry,
    method: MethodEntry,
    now: number,
  ): void {
    method.state = 'probing';
    method.phase += 1;
    method.probeRoundCounter += 1;
    method.probe = {
      round: method.probeRoundCounter,
      deadline: now + this.#policy.probe.roundMs,
      inFlight: 0,
      successes: 0,
      issued: 0,
    };
    this.#emit({
      type: 'probe-round-started',
      service,
      nodeId: node.id,
      method: method.name,
      round: method.probe.round,
      deadline: method.probe.deadline,
    });
  }

  #reIsolate(
    service: string,
    node: NodeEntry,
    method: MethodEntry,
    now: number,
    reason: 'probe-failure' | 'probe-deadline',
  ): void {
    method.isolationRound += 1;
    method.state = 'isolated';
    method.phase += 1;
    method.isolationUntil = now + this.#backoffMs(method.isolationRound);
    method.probe = null;
    this.#emit({
      type: 're-isolated',
      service,
      nodeId: node.id,
      method: method.name,
      round: method.isolationRound,
      until: method.isolationUntil,
      reason,
    });
  }

  #recover(
    service: string,
    svc: ServiceEntry,
    node: NodeEntry,
    method: MethodEntry,
    now: number,
  ): void {
    const round = method.probe?.round;
    method.state = 'healthy';
    method.phase += 1;
    method.consecutiveFailures = 0;
    method.isolationRound = 0;
    method.probe = null;
    this.#emit({
      type: 'recovered',
      service,
      nodeId: node.id,
      method: method.name,
      round,
    });
    // 恢复释放隔离名额 → 补入待隔离方法
    this.#fillPending(service, svc, now);
  }

  #fillPending(service: string, svc: ServiceEntry, now: number): void {
    while (this.#isolatedCount(svc) < this.#policy.maxIsolations) {
      const waiting: { node: NodeEntry; method: MethodEntry }[] = [];
      for (const node of svc.nodes.values()) {
        for (const method of node.methods.values()) {
          if (method.state === 'pending') waiting.push({ node, method });
        }
      }
      if (waiting.length === 0) return;
      // 错误率高→低、节点ID 小→大、方法名 小→大
      waiting.sort(
        (a, b) =>
          this.#score(b.method).rate - this.#score(a.method).rate ||
          compareId(a.node.id, b.node.id) ||
          compareId(a.method.name, b.method.name),
      );
      const { node, method } = waiting[0];
      method.isolationRound = 1;
      method.state = 'isolated';
      method.phase += 1;
      method.isolationUntil = now + this.#backoffMs(1);
      this.#emit({
        type: 'isolated',
        service,
        nodeId: node.id,
        method: method.name,
        round: 1,
        until: method.isolationUntil,
        reason: 'filled-from-pending',
      });
    }
  }

  #methodSnapshot(method: MethodEntry): MethodSnapshot {
    const score = this.#score(method);
    return {
      method: method.name,
      state: method.state,
      phase: method.phase,
      score: score.rate,
      validSamples: score.valid,
      remoteErrors: score.errors,
      consecutiveFailures: method.consecutiveFailures,
      cancels: method.cancels,
      localTimeouts: method.localTimeouts,
      isolation:
        method.state === 'isolated'
          ? { round: method.isolationRound, until: method.isolationUntil }
          : null,
      probe: method.probe ? { ...method.probe } : null,
    };
  }

  #snapshot(node: NodeEntry): NodeSnapshot {
    const methods = [...node.methods.values()]
      .sort((a, b) => compareId(a.name, b.name))
      .map((m) => this.#methodSnapshot(m));
    const def = this.#methodSnapshot(this.#method(node, DEFAULT_METHOD));
    return {
      id: node.id,
      region: node.region,
      generation: node.generation,
      methods,
      probeInFlight: this.#probeInFlight(node),
      probeCapacity: this.#policy.probe.concurrency,
      // 默认方法镜像
      state: def.state,
      phase: def.phase,
      score: def.score,
      validSamples: def.validSamples,
      remoteErrors: def.remoteErrors,
      consecutiveFailures: def.consecutiveFailures,
      cancels: def.cancels,
      localTimeouts: def.localTimeouts,
      isolation: def.isolation,
      probe: def.probe,
    };
  }

  #emit(event: Omit<RouterEvent, 'at'>): void {
    this.#events.push({ at: this.#clock(), ...event });
  }

  #diag(
    now: number,
    credential: Credential,
    outcome: Outcome,
    reason: DiagnosticReason,
  ): void {
    this.#diagnostics.push({
      at: now,
      service: credential.service,
      nodeId: credential.nodeId,
      method: credential.method,
      attemptId: credential.attemptId,
      outcome,
      reason,
    });
  }
}

export function createHealthRouter(config: RouterConfig): HealthRouter {
  return new HealthRouter(config);
}
