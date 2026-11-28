/**
 * 配置推送状态机（按资源类型分通道的差量分发）。
 *
 * 模型要点：
 * - 原子响应：一次响应携带一批资源事实与删除项，ACK 表示全部应用，NACK 表示全部未应用。
 * - 每个 (客户端, 资源类型) 最多一份在途响应，以 (streamId, type, nonce) 定位。
 * - 最新期望状态（desired）与客户端已确认状态（acked）分开保存；
 *   等待 ACK 期间 desired 可继续变化，确认后重新计算差量。
 * - ACK 只应用该响应携带的事实；NACK 不改变 acked；
 *   目标未变化时不立即循环重发被 NACK 的响应。
 */

export interface ResourceSnapshot {
  version: string;
  content: string;
}

/** 一次下推的响应。resources 为携带的事实，removed 为显式删除通知。 */
export interface PushResponse {
  streamId: number;
  type: string;
  nonce: string;
  resources: Record<string, ResourceSnapshot>;
  removed: string[];
}

/** 重连时客户端上报的初始版本表：type -> name -> version。 */
export type VersionTable = Record<string, Record<string, string>>;

/** 同名同版本但内容不同：来源冲突。 */
export class SourceConflictError extends Error {
  constructor(type: string, name: string, version: string) {
    super(`source conflict: ${type}/${name}@${version} already exists with different content`);
    this.name = 'SourceConflictError';
  }
}

interface Inflight {
  nonce: string;
  resources: Map<string, ResourceSnapshot>;
  removed: Set<string>;
}

/** 每个 (客户端, 资源类型) 的独立状态机。 */
interface TypeState {
  /** 客户端已确认状态：name -> version。 */
  acked: Map<string, string>;
  /** 当前订阅集合。 */
  subscriptions: Set<string>;
  /** 新兴趣代次：订阅产生的强制回包集合（即使版本相同也必须回当前内容或不存在结果）。 */
  forced: Set<string>;
  /** 在途响应，最多一份。 */
  inflight: Inflight | null;
  /** 被 NACK 且目标未变化的响应签名，抑制立即循环重发。 */
  suppressedSignature: string | null;
  nonceCounter: number;
}

interface ClientState {
  streamId: number;
  types: Map<string, TypeState>;
  outbox: PushResponse[];
}

function newTypeState(): TypeState {
  return {
    acked: new Map(),
    subscriptions: new Set(),
    forced: new Set(),
    inflight: null,
    suppressedSignature: null,
    nonceCounter: 0,
  };
}

/** 响应签名：仅由携带的事实决定（name@version 与删除项），用于 NACK 抑重。 */
function signatureOf(resources: Map<string, ResourceSnapshot>, removed: Set<string>): string {
  const r = [...resources.entries()].map(([n, s]) => `${n}@${s.version}`).sort();
  const d = [...removed].sort();
  return JSON.stringify({ r, d });
}

export class ConfigDistributor {
  /** 最新期望状态：type -> name -> snapshot。 */
  private desired = new Map<string, Map<string, ResourceSnapshot>>();
  private clients = new Map<string, ClientState>();
  private streamCounter = 0;

  // ---------------- 来源侧：期望状态录入 ----------------

  /**
   * 录入/更新资源。版本不可变：同名同版本不同内容抛 SourceConflictError；
   * 同名同版本同内容为幂等空操作；新版本触发差量推送。
   */
  upsertResource(type: string, name: string, version: string, content: string): void {
    const table = this.tableFor(type);
    const existing = table.get(name);
    if (existing) {
      if (existing.version === version) {
        if (existing.content !== content) throw new SourceConflictError(type, name, version);
        return; // 幂等
      }
    }
    table.set(name, { version, content });
    this.scheduleType(type);
  }

  /** 删除资源。对订阅该资源的客户端产生显式删除通知。 */
  deleteResource(type: string, name: string): void {
    const table = this.desired.get(type);
    if (!table || !table.has(name)) return;
    table.delete(name);
    this.scheduleType(type);
  }

  desiredVersion(type: string, name: string): string | undefined {
    return this.desired.get(type)?.get(name)?.version;
  }

  // ---------------- 客户端侧：连接 / 订阅 / 确认 ----------------

  /**
   * 建立新流（重连即新流代次）。用客户端给出的初始版本表重建 acked 基线，
   * 旧流的在途响应与未确认推断全部丢弃。返回新 streamId。
   */
  connect(clientId: string, initialVersions: VersionTable = {}): number {
    const streamId = ++this.streamCounter;
    const types = new Map<string, TypeState>();
    for (const [type, table] of Object.entries(initialVersions)) {
      const ts = newTypeState();
      ts.acked = new Map(Object.entries(table));
      types.set(type, ts);
    }
    this.clients.set(clientId, { streamId, types, outbox: [] });
    return streamId;
  }

  disconnect(clientId: string): void {
    this.clients.delete(clientId);
  }

  /**
   * 订阅资源名。每个名字创建新兴趣代次：即使客户端曾报告相同版本，
   * 也必须回当前内容或不存在结果。
   */
  subscribe(clientId: string, type: string, names: string[]): void {
    const client = this.requireClient(clientId);
    const ts = this.typeStateFor(client, type);
    for (const name of names) {
      ts.subscriptions.add(name);
      ts.forced.add(name);
    }
    this.maybeSend(client, type, ts);
  }

  /** 退订：不再推该项。已确认状态保留为事实，但不恢复订阅、不满足新代次。 */
  unsubscribe(clientId: string, type: string, names: string[]): void {
    const client = this.clients.get(clientId);
    if (!client) return;
    const ts = client.types.get(type);
    if (!ts) return;
    for (const name of names) {
      ts.subscriptions.delete(name);
      ts.forced.delete(name);
    }
  }

  /**
   * ACK：只应用该 nonce 响应携带的事实，随后重新计算差量。
   * 以 (streamId, type, nonce) 定位；旧流或未知 nonce 一律忽略。
   */
  ack(clientId: string, streamId: number, type: string, nonce: string): boolean {
    const located = this.locateInflight(clientId, streamId, type, nonce);
    if (!located) return false;
    const { client, ts, inflight } = located;
    for (const [name, snap] of inflight.resources) ts.acked.set(name, snap.version);
    for (const name of inflight.removed) ts.acked.delete(name);
    ts.inflight = null;
    this.maybeSend(client, type, ts);
    return true;
  }

  /**
   * NACK：不改变已确认状态。目标未变化时不立即循环重发；
   * 目标变化（或新订阅代次强制回包）时才发新响应。
   */
  nack(clientId: string, streamId: number, type: string, nonce: string): boolean {
    const located = this.locateInflight(clientId, streamId, type, nonce);
    if (!located) return false;
    const { client, ts, inflight } = located;
    ts.suppressedSignature = signatureOf(inflight.resources, inflight.removed);
    ts.inflight = null;
    this.maybeSend(client, type, ts);
    return true;
  }

  /** 取走该客户端全部待发送响应（按产生顺序）。 */
  takeResponses(clientId: string): PushResponse[] {
    const client = this.clients.get(clientId);
    if (!client) return [];
    return client.outbox.splice(0, client.outbox.length);
  }

  /** 客户端已确认状态快照：name -> version。 */
  confirmedState(clientId: string, type: string): Record<string, string> {
    const ts = this.clients.get(clientId)?.types.get(type);
    return ts ? Object.fromEntries(ts.acked) : {};
  }

  subscriptionsOf(clientId: string, type: string): string[] {
    const ts = this.clients.get(clientId)?.types.get(type);
    return ts ? [...ts.subscriptions].sort() : [];
  }

  /** 当前在途响应的 nonce（测试/观测用）。 */
  inflightNonce(clientId: string, type: string): string | null {
    return this.clients.get(clientId)?.types.get(type)?.inflight?.nonce ?? null;
  }

  // ---------------- 内部 ----------------

  private tableFor(type: string): Map<string, ResourceSnapshot> {
    let table = this.desired.get(type);
    if (!table) {
      table = new Map();
      this.desired.set(type, table);
    }
    return table;
  }

  private requireClient(clientId: string): ClientState {
    const client = this.clients.get(clientId);
    if (!client) throw new Error(`unknown client: ${clientId}`);
    return client;
  }

  private typeStateFor(client: ClientState, type: string): TypeState {
    let ts = client.types.get(type);
    if (!ts) {
      ts = newTypeState();
      client.types.set(type, ts);
    }
    return ts;
  }

  private locateInflight(
    clientId: string,
    streamId: number,
    type: string,
    nonce: string,
  ): { client: ClientState; ts: TypeState; inflight: Inflight } | null {
    const client = this.clients.get(clientId);
    if (!client || client.streamId !== streamId) return null; // 旧流迟到，忽略
    const ts = client.types.get(type);
    if (!ts || !ts.inflight || ts.inflight.nonce !== nonce) return null;
    return { client, ts, inflight: ts.inflight };
  }

  /** 期望状态变化后，唤醒所有连接客户端在该类型上的状态机。 */
  private scheduleType(type: string): void {
    for (const client of this.clients.values()) {
      const ts = client.types.get(type);
      if (ts) this.maybeSend(client, type, ts);
    }
  }

  /**
   * 核心差量计算：无在途响应时，对订阅集合比较 desired 与 acked，
   * 加上新兴趣代次的强制回包，组成一份原子响应发出。
   */
  private maybeSend(client: ClientState, type: string, ts: TypeState): void {
    if (ts.inflight) return; // 每类型最多一份在途响应

    const desiredTable = this.desired.get(type);
    const resources = new Map<string, ResourceSnapshot>();
    const removed = new Set<string>();
    let hasForced = false;

    for (const name of ts.subscriptions) {
      const snap = desiredTable?.get(name);
      const isForced = ts.forced.has(name);
      if (snap) {
        if (isForced || ts.acked.get(name) !== snap.version) {
          resources.set(name, snap);
          if (isForced) hasForced = true;
        }
      } else {
        // 不存在结果：显式删除通知（含订阅时即不存在的名字）。
        if (isForced || ts.acked.has(name)) {
          removed.add(name);
          if (isForced) hasForced = true;
        }
      }
    }

    if (resources.size === 0 && removed.size === 0) return;

    // NACK 抑重：目标未变化时不立即循环重发；新订阅代次的强制回包不受抑制。
    if (!hasForced && signatureOf(resources, removed) === ts.suppressedSignature) return;

    const nonce = `${client.streamId}:${type}:${++ts.nonceCounter}`;
    ts.inflight = { nonce, resources, removed };
    ts.suppressedSignature = null;
    for (const name of [...resources.keys(), ...removed]) ts.forced.delete(name);
    client.outbox.push({
      streamId: client.streamId,
      type,
      nonce,
      resources: Object.fromEntries(resources),
      removed: [...removed].sort(),
    });
  }
}
