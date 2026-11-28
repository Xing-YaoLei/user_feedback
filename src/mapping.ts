import { topicRid } from './envelope.ts';

/**
 * 一条有限映射表项：入站资源（远端集群的某个主题稳定 ID）映射到
 * 本地的主题稳定 ID，并可附带一个显示名。
 *
 * 显示名只影响总线投递时的展示名字，不参与去重身份。
 */
export interface TopicMappingEntry {
  /** 入站主题稳定资源 ID（cluster/topicStableId）。 */
  readonly incomingRid: string;
  /** 本地主题稳定 ID（去重身份的一部分，不随显示名变化）。 */
  readonly localTopicStableId: string;
  /** 本地展示用主题名，可与稳定 ID 不同，也可与其他主题撞名。 */
  readonly localDisplayName: string;
}

/**
 * 一条桥的会话配置。映射与邻接关系在「一轮桥会话」内固定：
 * 会话期间主题改显示名不改变任何去重身份；需要改名就开启新一轮会话。
 */
export interface BridgeSession {
  readonly bridgeId: string;
  /** 对端集群 ID。 */
  readonly peerCluster: string;
  /** 有限映射表，按 incomingRid 建索引，未登记的资源一律拒绝。 */
  readonly mappings: readonly TopicMappingEntry[];
  /**
   * 邻接关系：本地主题稳定 ID -> 对端主题稳定资源 ID 列表。
   * 即某个本地主题上的事件允许经本桥转发到哪些对端资源。
   */
  readonly adjacency: Readonly<Record<string, readonly string[]>>;
}

export class MappingNotFoundError extends Error {
  constructor(bridgeId: string, incomingRid: string) {
    super(`桥 ${bridgeId} 的固定映射表中没有资源 ${incomingRid}`);
    this.name = 'MappingNotFoundError';
  }
}

/** 一轮桥会话的解析视图，供内核查询。 */
export class SessionTopology {
  private readonly byBridge = new Map<string, BridgeSession>();
  private readonly mappingIndex = new Map<string, TopicMappingEntry>();

  constructor(localCluster: string, sessions: readonly BridgeSession[]) {
    this.localCluster = localCluster;
    for (const s of sessions) {
      if (this.byBridge.has(s.bridgeId)) {
        throw new Error(`重复的桥会话: ${s.bridgeId}`);
      }
      this.byBridge.set(s.bridgeId, s);
      for (const m of s.mappings) {
        this.mappingIndex.set(this.mappingKey(s.bridgeId, m.incomingRid), m);
      }
    }
  }

  readonly localCluster: string;

  /** 映射键必须同时含桥 ID：同一资源在不同桥上可以有不同映射。 */
  mappingKey(bridgeId: string, incomingRid: string): string {
    return `${bridgeId}::${incomingRid}`;
  }

  getBridge(bridgeId: string): BridgeSession {
    const s = this.byBridge.get(bridgeId);
    if (!s) throw new Error(`未知的桥: ${bridgeId}`);
    return s;
  }

  /** 本轮会话的全部桥（邻接关系调和时遍历用）。 */
  sessions(): readonly BridgeSession[] {
    return [...this.byBridge.values()];
  }

  resolveMapping(bridgeId: string, incomingRid: string): TopicMappingEntry {
    const m = this.mappingIndex.get(this.mappingKey(bridgeId, incomingRid));
    if (!m) throw new MappingNotFoundError(bridgeId, incomingRid);
    return m;
  }

  /** 本地集群上某主题稳定 ID 的资源 ID。 */
  localRid(localTopicStableId: string): string {
    return topicRid(this.localCluster, localTopicStableId);
  }

  /** 某本地主题经指定桥允许转发的对端资源（邻接表在会话内固定）。 */
  targetsFor(bridgeId: string, localTopicStableId: string): readonly string[] {
    return this.getBridge(bridgeId).adjacency[localTopicStableId] ?? [];
  }
}
