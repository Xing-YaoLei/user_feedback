/**
 * 集群状态工具：把“当前实际副本 + 进行中副本”的输入归一化为
 * 规划器/执行器共用的内存状态，并统一计算槽位占用。
 *
 * 关键语义：
 * - 进行中副本（inflight）与实际副本一样占用 Broker 槽位；
 * - 但只有实际副本计入分区的“可用副本数 / 覆盖故障域数”；
 * - 同一 Broker 上同一分区至多有一个副本（实际或进行中）。
 */

import type {
  BrokerId,
  BrokerSpec,
  DomainId,
  DomainQuotaSpec,
  InFlightReplica,
  PartitionId,
} from './types.ts';

export interface ClusterState {
  brokers: Map<BrokerId, BrokerSpec>;
  /** 分区 -> 持有其“实际副本”的 Broker 集合。 */
  actual: Map<PartitionId, Set<BrokerId>>;
  /** slotKey(partition, broker) -> 进行中复制的 requestId。 */
  inflight: Map<string, string>;
  /**
   * slotKey(partition, broker) -> 发起该复制的源副本 Broker。
   * 用于为“源所在故障域的出站名额”精确记账；只有目标 Broker 信息时
   * 无法判断出站名额，故源信息缺省时会计为未知（只计目标域入站名额）。
   */
  inflightSource: Map<string, BrokerId>;
}

/** 单元分隔符，避免 Broker 名互为后缀时的字符串匹配误伤。 */
const SLOT_SEP = '␟';

export function slotKey(partition: PartitionId, broker: BrokerId): string {
  return `${partition}${SLOT_SEP}${broker}`;
}

export function parseSlotKey(key: string): { partition: PartitionId; broker: BrokerId } {
  const idx = key.indexOf(SLOT_SEP);
  return { partition: key.slice(0, idx), broker: key.slice(idx + 1) };
}

export function buildClusterState(
  brokers: BrokerSpec[],
  current: Record<PartitionId, BrokerId[]>,
  inflight: InFlightReplica[] = [],
): ClusterState {
  const brokerMap = new Map<BrokerId, BrokerSpec>();
  for (const b of brokers) brokerMap.set(b.id, b);

  const actual = new Map<PartitionId, Set<BrokerId>>();
  for (const [partition, list] of Object.entries(current)) {
    const set = new Set<BrokerId>();
    for (const b of list) {
      if (!brokerMap.has(b)) {
        throw new Error(`current 中引用了不存在的 Broker: ${b}（分区 ${partition}）`);
      }
      set.add(b);
    }
    actual.set(partition, set);
  }

  const inflightMap = new Map<string, string>();
  const inflightSource = new Map<string, BrokerId>();
  for (const r of inflight) {
    if (!brokerMap.has(r.broker)) {
      throw new Error(`inflight 中引用了不存在的 Broker: ${r.broker}（分区 ${r.partition}）`);
    }
    const key = slotKey(r.partition, r.broker);
    inflightMap.set(key, r.requestId);
    if (r.source !== undefined) {
      if (!brokerMap.has(r.source)) {
        throw new Error(`inflight 中引用了不存在的源 Broker: ${r.source}（分区 ${r.partition}）`);
      }
      inflightSource.set(key, r.source);
    }
  }
  return { brokers: brokerMap, actual, inflight: inflightMap, inflightSource };
}

export function inflightEntries(state: ClusterState): Array<{
  partition: PartitionId;
  broker: BrokerId;
  requestId: string;
}> {
  const out: Array<{ partition: PartitionId; broker: BrokerId; requestId: string }> = [];
  for (const [key, requestId] of state.inflight) {
    const { partition, broker } = parseSlotKey(key);
    out.push({ partition, broker, requestId });
  }
  return out;
}

/** Broker 上的总占用 = 实际副本数 + 进行中副本数。 */
export function usageOf(state: ClusterState, broker: BrokerId): number {
  let n = 0;
  for (const set of state.actual.values()) if (set.has(broker)) n++;
  for (const entry of inflightEntries(state)) if (entry.broker === broker) n++;
  return n;
}

export function hasReplica(state: ClusterState, partition: PartitionId, broker: BrokerId): boolean {
  return state.actual.get(partition)?.has(broker) === true
    || state.inflight.has(slotKey(partition, broker));
}

export function domainOf(state: ClusterState, broker: BrokerId): string {
  const spec = state.brokers.get(broker);
  if (!spec) throw new Error(`未知 Broker: ${broker}`);
  return spec.domain;
}

/** 分区实际副本覆盖的故障域集合。 */
export function actualDomains(state: ClusterState, partition: PartitionId): Set<string> {
  const domains = new Set<string>();
  for (const b of state.actual.get(partition) ?? []) domains.add(domainOf(state, b));
  return domains;
}

// ---------------------------------------------------------------------------
// 故障域复制名额
// ---------------------------------------------------------------------------

/**
 * 故障域复制名额表。未登记的故障域不限名额（入站/出站均为 Infinity）。
 */
export class DomainQuotas {
  private readonly inbound = new Map<DomainId, number>();
  private readonly outbound = new Map<DomainId, number>();
  /** 本表是否登记过任何故障域；未登记时所有准入判断视作“不限”。 */
  readonly restricted: boolean;

  constructor(specs: DomainQuotaSpec[] = []) {
    for (const s of specs) {
      if (!Number.isInteger(s.inbound) || s.inbound < 0) {
        throw new Error(`故障域 ${s.id} 的入站名额必须是非负整数，实际为 ${String(s.inbound)}`);
      }
      if (!Number.isInteger(s.outbound) || s.outbound < 0) {
        throw new Error(`故障域 ${s.id} 的出站名额必须是非负整数，实际为 ${String(s.outbound)}`);
      }
      if (this.inbound.has(s.id) || this.outbound.has(s.id)) {
        throw new Error(`故障域 ${s.id} 的复制名额重复定义`);
      }
      this.inbound.set(s.id, s.inbound);
      this.outbound.set(s.id, s.outbound);
    }
    this.restricted = specs.length > 0;
  }

  inboundOf(domain: DomainId): number {
    return this.inbound.get(domain) ?? Number.POSITIVE_INFINITY;
  }

  outboundOf(domain: DomainId): number {
    return this.outbound.get(domain) ?? Number.POSITIVE_INFINITY;
  }

  /**
   * 当前进行中复制对名额的占用。
   * - 目标 Broker 所在域计一次入站；
   * - 若已知源 Broker，源所在域计一次出站。
   * 同域复制的 source 与 target 同域，两端的消耗自然分别计入该域。
   */
  usage(state: ClusterState): { inbound: Map<DomainId, number>; outbound: Map<DomainId, number> } {
    const inbound = new Map<DomainId, number>();
    const outbound = new Map<DomainId, number>();
    for (const key of state.inflight.keys()) {
      const { broker } = parseSlotKey(key);
      const targetDomain = domainOf(state, broker);
      inbound.set(targetDomain, (inbound.get(targetDomain) ?? 0) + 1);
      const source = state.inflightSource.get(key);
      if (source !== undefined) {
        const sourceDomain = domainOf(state, source);
        outbound.set(sourceDomain, (outbound.get(sourceDomain) ?? 0) + 1);
      }
    }
    return { inbound, outbound };
  }

  /** 判断一次从 source 到 target 的复制是否还能同时取得两端名额。 */
  allows(
    state: ClusterState,
    source: BrokerId,
    target: BrokerId,
    usage = this.usage(state),
  ): boolean {
    if (!this.restricted) return true;
    const targetDomain = domainOf(state, target);
    const sourceDomain = domainOf(state, source);
    const inUsed = usage.inbound.get(targetDomain) ?? 0;
    if (inUsed + 1 > this.inboundOf(targetDomain)) return false;
    const outUsed = usage.outbound.get(sourceDomain) ?? 0;
    if (outUsed + 1 > this.outboundOf(sourceDomain)) return false;
    return true;
  }
}
