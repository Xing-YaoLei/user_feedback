import type { OriginalIdentity } from './identity.ts';

/**
 * 主题稳定资源 ID（resource id）：全局定位一个集群上的某个主题资源。
 * 与显示名解耦——显示名可以在不同桥上被映射成任意名字，rid 不变。
 */
export function topicRid(clusterId: string, topicStableId: string): string {
  return `${clusterId}/${topicStableId}`;
}

export function ridCluster(rid: string): string {
  const i = rid.indexOf('/');
  return i < 0 ? rid : rid.slice(0, i);
}

export function ridTopic(rid: string): string {
  const i = rid.indexOf('/');
  return i < 0 ? '' : rid.slice(i + 1);
}

/**
 * 桥接信封。
 *
 * 桥只转发信封，从不重铸 identity。`visitedPath` 是事件已经过的主题
 * 稳定资源 ID 路径（按首次访问顺序），用于回环检测：目标已在路径中
 * 说明该方向构成回边，必须停止并记录回环。
 */
export interface BridgeEnvelope {
  /** 全程不变的原始身份。 */
  readonly identity: OriginalIdentity;
  /** 不透明载荷字节（内核不解析、不信任其中任何来源字段）。 */
  readonly payload: Uint8Array;
  /** 已访问主题稳定资源 ID 路径，含当前正在接纳的资源。 */
  readonly visitedPath: readonly string[];
}
