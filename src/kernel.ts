import type { BridgeEnvelope } from './envelope.ts';
import { topicRid } from './envelope.ts';
import {
  identityKey,
  payloadHash,
  stableForwardId,
  type OriginalIdentity,
} from './identity.ts';
import type { LocalBus, BusMessage } from './local-bus.ts';
import { base64Decode, base64Encode } from './storage.ts';
import type {
  KernelState,
  StateStore,
  StoredDelivery,
  StoredForward,
  StoredLoop,
} from './storage.ts';
import type { TargetAdapter } from './adapter.ts';
import type { SessionTopology, TopicMappingEntry } from './mapping.ts';

/** 可信入口的发布输入：身份由应用在入口铸造，载荷来源字段从不被读取。 */
export interface PublishInput {
  readonly identity: OriginalIdentity;
  readonly payload: Uint8Array;
  readonly localTopicStableId: string;
  readonly displayName?: string;
}

export type ReceiveKind = 'accepted' | 'duplicate' | 'conflict' | 'loop';

export interface ReceiveOutcome {
  readonly kind: ReceiveKind;
  readonly identityKey: string;
  readonly localTopicStableId: string;
  /** 接纳后该事件已知的已访问资源并集（回环/冲突时为到达路径）。 */
  readonly visitedUnion: readonly string[];
}

export interface DriveFailure {
  readonly forwardId: string;
  readonly bridgeId: string;
  readonly targetRid: string;
  readonly error: string;
}

export interface DriveReport {
  /** 本轮实际成功接纳的方向。 */
  readonly acked: string[];
  /** 目标侧去重命中（确认丢失后的补发，对端只接纳一次）。 */
  readonly duplicate: string[];
  /** 对端暂时失败、仍待补发的方向。 */
  readonly failed: DriveFailure[];
  /** 本轮没有触碰的、早已确认的方向数。 */
  readonly alreadyAcked: number;
}

function compositeKey(identityKeyVal: string, localTopicStableId: string): string {
  return `${identityKeyVal}::${localTopicStableId}`;
}

function loopKey(identityKeyVal: string, bridgeId: string, targetRid: string): string {
  return `${identityKeyVal}::${bridgeId}::${targetRid}`;
}

/** 有序并集：保留首次出现顺序，重复路径不产生重复元素。 */
function orderedUnion(base: readonly string[], extra: readonly string[]): string[] {
  const out = [...base];
  const seen = new Set(out);
  for (const r of extra) {
    if (!seen.has(r)) {
      seen.add(r);
      out.push(r);
    }
  }
  return out;
}

/**
 * 联邦消息桥内核。
 *
 * 不变量：
 * 1. 转发中的原始身份始终不变，内核从不根据载荷内容重铸身份；
 * 2. 本地投递按 (原始身份, 本地主题稳定 ID) 复合键去重，显示名不参与；
 * 3. 身份相同但载荷不同 => 冲突，不覆盖、不二次投递；
 * 4. 目标已在已访问路径中 => 该方向停止并记录回环；
 * 5. 接纳记录与转发待办先一起原子持久化，再确认输入；
 * 6. 转发按稳定转发 ID 幂等，重启/确认丢失后只补发未确认方向。
 */
export class BridgeKernel {
  readonly localCluster: string;
  private readonly topology: SessionTopology;
  private readonly store: StateStore;
  private readonly bus: LocalBus;
  private readonly clock: () => number;
  private state: KernelState;
  private readonly deliveryIndex = new Map<string, StoredDelivery>();
  private readonly forwardIndex = new Map<string, StoredForward>();
  private readonly loopIndex = new Set<string>();
  /** 适配器按 (桥, 目标资源) 定位：同一座桥的不同方向是不同适配器。 */
  private readonly adapters: Map<string, TargetAdapter>;

  constructor(
    localCluster: string,
    topology: SessionTopology,
    store: StateStore,
    bus: LocalBus,
    adapters: Iterable<TargetAdapter>,
    clock: () => number = () => Date.now(),
  ) {
    this.localCluster = localCluster;
    this.topology = topology;
    this.store = store;
    this.bus = bus;
    this.clock = clock;
    this.state = store.load();
    this.adapters = new Map();
    for (const a of adapters) this.registerAdapter(a);
    for (const d of this.state.deliveries) {
      this.deliveryIndex.set(compositeKey(d.identityKey, d.localTopicStableId), d);
    }
    for (const f of this.state.forwards) this.forwardIndex.set(f.forwardId, f);
    for (const l of this.state.loops) {
      this.loopIndex.add(loopKey(l.identityKey, l.bridgeId, l.targetRid));
    }
  }

  /**
   * 后置注册一个方向适配器（用于先建内核、再接线的拓扑装配）。
   * 适配器声明 targetRid 时只注册该方向；否则注册该桥邻接表中的全部方向。
   */
  registerAdapter(adapter: TargetAdapter): void {
    if (adapter.targetRid !== undefined) {
      this.adapters.set(this.adapterKey(adapter.bridgeId, adapter.targetRid), adapter);
      return;
    }
    const targets = this.adapterTargets(adapter.bridgeId);
    if (targets.length === 0) {
      throw new Error(`适配器桥 ${adapter.bridgeId} 不在本内核会话配置中`);
    }
    for (const targetRid of targets) {
      this.adapters.set(this.adapterKey(adapter.bridgeId, targetRid), adapter);
    }
  }

  /**
   * 可信入口：本地应用发布事件。身份来自入参（应用在可信边界铸造），
   * 绝不从 payload 的来源字段推断。
   */
  publish(input: PublishInput): ReceiveOutcome {
    const localRid = this.topology.localRid(input.localTopicStableId);
    const mapping: TopicMappingEntry = {
      incomingRid: localRid,
      localTopicStableId: input.localTopicStableId,
      localDisplayName: input.displayName ?? input.localTopicStableId,
    };
    return this.acceptInternal(
      input.identity,
      input.payload,
      [localRid],
      mapping,
      null,
    );
  }

  /**
   * 桥接入口：接收经某条桥到达的信封。
   * @param bridgeId 到达所经的桥（须在本轮会话固定配置中）
   * @param fromRid  入站主题稳定资源 ID（映射表按键查询，未登记则拒绝）
   *
   * 路径语义：envelope.visitedPath 只含「此前已访问」的资源，
   * 不含当前正在接纳的本地资源；本地资源在接纳时并入并集。
   */
  receive(bridgeId: string, fromRid: string, envelope: BridgeEnvelope): ReceiveOutcome {
    const session = this.topology.getBridge(bridgeId);
    if (ridClusterOf(fromRid) !== session.peerCluster) {
      throw new Error(
        `桥 ${bridgeId} 的对端是 ${session.peerCluster}，但入站资源来自 ${fromRid}`,
      );
    }
    const mapping = this.topology.resolveMapping(bridgeId, fromRid);
    const localRid = this.topology.localRid(mapping.localTopicStableId);

    // 入向回环：本地资源此前已在访问路径上出现过，停止本方向并记录。
    if (envelope.visitedPath.includes(localRid)) {
      const atPath = [...envelope.visitedPath, localRid];
      this.recordLoop(identityKey(envelope.identity), bridgeId, localRid, atPath);
      this.store.save(this.state);
      return {
        kind: 'loop',
        identityKey: identityKey(envelope.identity),
        localTopicStableId: mapping.localTopicStableId,
        visitedUnion: atPath,
      };
    }

    // 把当前本地资源并入已访问路径，再进入统一的接纳/调和流程。
    return this.acceptInternal(
      envelope.identity,
      envelope.payload,
      [...envelope.visitedPath, localRid],
      mapping,
      bridgeId,
    );
  }

  /**
   * 驱动全部未确认方向。已确认方向不会重发；适配器按稳定转发 ID 幂等。
   */
  driveForwarding(): DriveReport {
    const acked: string[] = [];
    const duplicate: string[] = [];
    const failed: DriveFailure[] = [];
    let alreadyAcked = 0;

    for (const fwd of this.state.forwards) {
      if (fwd.status === 'acked') {
        alreadyAcked += 1;
        continue;
      }
      const adapter = this.adapters.get(this.adapterKey(fwd.bridgeId, fwd.targetRid));
      if (!adapter) {
        failed.push({
          forwardId: fwd.forwardId,
          bridgeId: fwd.bridgeId,
          targetRid: fwd.targetRid,
          error: `没有注册桥 ${fwd.bridgeId} 朝 ${fwd.targetRid} 的目标适配器`,
        });
        continue;
      }
      const delivery = this.deliveryIndex.get(
        compositeKey(fwd.identityKey, fwd.localTopicStableId),
      );
      if (!delivery) {
        failed.push({
          forwardId: fwd.forwardId,
          bridgeId: fwd.bridgeId,
          targetRid: fwd.targetRid,
          error: '找不到对应的本地接纳记录',
        });
        continue;
      }

      // 信封只携带此前已访问的资源（含本资源）；目标资源由对端并入。
      const envelope: BridgeEnvelope = {
        identity: delivery.identity,
        payload: base64Decode(delivery.payloadBase64),
        visitedPath: [...delivery.visitedUnion],
      };
      // 待办上记录「若发出，对端将看到的完整路径」用于轨迹审计。
      fwd.outgoingPath = [...delivery.visitedUnion, fwd.targetRid];

      try {
        const firstTime = adapter.accept(fwd.forwardId, envelope);
        // 先在内存翻转，再原子落盘；落盘失败则回退为 pending，等待补发。
        fwd.status = 'acked';
        fwd.ackedAt = this.clock();
        try {
          this.store.save(this.state);
        } catch (saveErr) {
          fwd.status = 'pending';
          fwd.ackedAt = null;
          throw saveErr;
        }
        if (firstTime) acked.push(fwd.forwardId);
        else duplicate.push(fwd.forwardId);
      } catch (err) {
        failed.push({
          forwardId: fwd.forwardId,
          bridgeId: fwd.bridgeId,
          targetRid: fwd.targetRid,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { acked, duplicate, failed, alreadyAcked };
  }

  /**
   * 崩溃恢复：把落盘后、总线投递标记前中断的记录重新投递给总线。
   * 总线需按复合键幂等（RecordingBus 已内置），因此不会重复入总线。
   */
  recoverPendingBusDeliveries(): number {
    let n = 0;
    for (const d of this.state.deliveries) {
      if (d.deliveredToBus || d.conflict) continue;
      this.deliverToBus(d);
      d.deliveredToBus = true;
      this.store.save(this.state);
      n += 1;
    }
    return n;
  }

  // ---- 只读视图（供测试与运维观察） ----

  getDelivery(identity: OriginalIdentity, localTopicStableId: string): StoredDelivery | undefined {
    return this.deliveryIndex.get(compositeKey(identityKey(identity), localTopicStableId));
  }

  forwardsFor(identity: OriginalIdentity): StoredForward[] {
    const key = identityKey(identity);
    return this.state.forwards.filter((f) => f.identityKey === key);
  }

  loopsFor(identity: OriginalIdentity): StoredLoop[] {
    const key = identityKey(identity);
    return this.state.loops.filter((l) => l.identityKey === key);
  }

  snapshot(): KernelState {
    return this.state;
  }

  // ---- 内部实现 ----

  private adapterKey(bridgeId: string, targetRid: string): string {
    return `${bridgeId}::${targetRid}`;
  }

  /** 某座桥在本内核邻接表中的全部目标资源。 */
  private adapterTargets(bridgeId: string): string[] {
    const session = this.topology.sessions().find((s) => s.bridgeId === bridgeId);
    if (!session) return [];
    const out: string[] = [];
    for (const targets of Object.values(session.adjacency)) {
      for (const t of targets) if (!out.includes(t)) out.push(t);
    }
    return out;
  }

  private acceptInternal(
    identity: OriginalIdentity,
    payload: Uint8Array,
    path: string[],
    mapping: TopicMappingEntry,
    arrivedViaBridge: string | null,
  ): ReceiveOutcome {
    const idKey = identityKey(identity);
    const hash = payloadHash(payload);
    const key = compositeKey(idKey, mapping.localTopicStableId);
    const existing = this.deliveryIndex.get(key);

    if (existing) {
      // 身份相同但载荷不同 => 冲突：保留首份载荷，不重复投递。
      if (existing.payloadHash !== hash) {
        existing.conflict = true;
        this.store.save(this.state);
        return {
          kind: 'conflict',
          identityKey: idKey,
          localTopicStableId: mapping.localTopicStableId,
          visitedUnion: [...existing.visitedUnion],
        };
      }

      // 同事件多路径到达：只合并访问路径并集与到达桥轨迹。
      existing.visitedUnion = orderedUnion(existing.visitedUnion, path);
      if (arrivedViaBridge && !existing.arrivedViaBridges.includes(arrivedViaBridge)) {
        existing.arrivedViaBridges.push(arrivedViaBridge);
      }
      this.reconcileDirections(existing);
      this.store.save(this.state);
      return {
        kind: 'duplicate',
        identityKey: idKey,
        localTopicStableId: mapping.localTopicStableId,
        visitedUnion: [...existing.visitedUnion],
      };
    }

    const now = this.clock();
    const delivery: StoredDelivery = {
      identity,
      identityKey: idKey,
      localTopicStableId: mapping.localTopicStableId,
      localDisplayName: mapping.localDisplayName,
      payloadBase64: base64Encode(payload),
      payloadHash: hash,
      visitedUnion: orderedUnion([], path),
      arrivedViaBridges: arrivedViaBridge ? [arrivedViaBridge] : [],
      conflict: false,
      deliveredToBus: false,
      firstSeen: now,
    };
    this.state.deliveries.push(delivery);
    this.deliveryIndex.set(key, delivery);

    // 接纳记录与全部转发待办/回环在同一次落盘里原子生效。
    this.reconcileDirections(delivery);
    this.store.save(this.state);

    // 落盘成功后才入本地总线；总线按复合键幂等。
    this.deliverToBus(delivery);
    delivery.deliveredToBus = true;
    this.store.save(this.state);

    return {
      kind: 'accepted',
      identityKey: idKey,
      localTopicStableId: mapping.localTopicStableId,
      visitedUnion: [...delivery.visitedUnion],
    };
  }

  /**
   * 依据会话内固定的邻接关系，调和某接纳记录的全部转发方向：
   * - 目标已在访问路径并集中 => 回环，记录且不产生待办；
   * - 尚未访问的目标 => 确保存在一个待办（已确认的不回退）。
   * 多路径合并后新出现的回环会取代此前挂起的同方向待办。
   */
  private reconcileDirections(delivery: StoredDelivery): void {
    const now = this.clock();
    for (const session of this.topology.sessions()) {
      const targets = this.topology.targetsFor(
        session.bridgeId,
        delivery.localTopicStableId,
      );
      for (const targetRid of targets) {
        const fwdId = stableForwardId(delivery.identity, session.bridgeId, targetRid);

        if (delivery.visitedUnion.includes(targetRid)) {
          // 多路径合并后新出现的回环：撤销同方向待办（无论是否已确认），
          // 并留下回环记录。已确认方向被撤销意味着该转发实际已送达对端，
          // 但本地不再重发；回环事实由 loop 记录承载，重启后不会复活。
          const existingFwd = this.forwardIndex.get(fwdId);
          if (existingFwd) this.removeForward(existingFwd);
          this.recordLoop(
            delivery.identityKey,
            session.bridgeId,
            targetRid,
            [...delivery.visitedUnion],
          );
          continue;
        }

        if (this.forwardIndex.has(fwdId)) continue;
        const fwd: StoredForward = {
          forwardId: fwdId,
          identity: delivery.identity,
          identityKey: delivery.identityKey,
          bridgeId: session.bridgeId,
          targetRid,
          localTopicStableId: delivery.localTopicStableId,
          outgoingPath: [...delivery.visitedUnion, targetRid],
          status: 'pending',
          createdAt: now,
          ackedAt: null,
        };
        this.state.forwards.push(fwd);
        this.forwardIndex.set(fwdId, fwd);
      }
    }
  }

  private removeForward(fwd: StoredForward): void {
    const i = this.state.forwards.indexOf(fwd);
    if (i >= 0) this.state.forwards.splice(i, 1);
    this.forwardIndex.delete(fwd.forwardId);
  }

  private recordLoop(
    identityKeyVal: string,
    bridgeId: string,
    targetRid: string,
    atPath: string[],
  ): void {
    const key = loopKey(identityKeyVal, bridgeId, targetRid);
    if (this.loopIndex.has(key)) return;
    this.loopIndex.add(key);
    const loop: StoredLoop = {
      identityKey: identityKeyVal,
      bridgeId,
      targetRid,
      atPath,
      detectedAt: this.clock(),
    };
    this.state.loops.push(loop);
  }

  private deliverToBus(delivery: StoredDelivery): void {
    const message: BusMessage = {
      identity: delivery.identity,
      localTopicStableId: delivery.localTopicStableId,
      displayName: delivery.localDisplayName,
      payload: base64Decode(delivery.payloadBase64),
      visitedPath: [...delivery.visitedUnion],
    };
    this.bus.publish(message);
  }
}

function ridClusterOf(rid: string): string {
  const i = rid.indexOf('/');
  return i < 0 ? rid : rid.slice(0, i);
}

/** 供适配器层在构造信封时复用的资源 ID 助手。 */
export { topicRid };
