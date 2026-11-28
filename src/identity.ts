import { createHash } from 'node:crypto';

/**
 * 原始身份（identity）。
 *
 * 事件在跨集群桥转发的整个生命周期内，这份身份始终不变：
 * 即使中间桥把主题显示名改成完全不同的名字，即使同一条事件经过
 * 多条路径到达，接收方看到的 identity 都与首发集群铸造的完全一致。
 *
 * 去重与冲突判定只使用这里的字段，绝不使用载荷里的任何来源字段，
 * 也不使用显示主题名（displayName）。
 */
export interface OriginalIdentity {
  /** 来源集群 ID（事件最初发布的集群）。 */
  readonly originCluster: string;
  /** 主题稳定 ID（不随显示名改名而变化）。 */
  readonly topicStableId: string;
  /** 分区。 */
  readonly partition: number;
  /** 代次（主题/分区领导层代次，用于区分不同世代的 offset 空间）。 */
  readonly epoch: number;
  /** 分区内 offset。 */
  readonly offset: number;
}

/** 身份的规范字符串形式，作为稳定复合键的一部分。 */
export function identityKey(id: OriginalIdentity): string {
  return `${id.originCluster}#${id.topicStableId}#${id.partition}#${id.epoch}#${id.offset}`;
}

export function sameIdentity(a: OriginalIdentity, b: OriginalIdentity): boolean {
  return (
    a.originCluster === b.originCluster &&
    a.topicStableId === b.topicStableId &&
    a.partition === b.partition &&
    a.epoch === b.epoch &&
    a.offset === b.offset
  );
}

/**
 * 稳定转发 ID：由「原始身份 + 目标方向（桥、目标主题稳定资源）」确定性派生。
 *
 * 同一个事件朝同一个目标的转发，无论重试多少次、内核重启多少次，
 * 该 ID 都相同，目标适配器据此实现幂等接纳。
 */
export function stableForwardId(
  id: OriginalIdentity,
  bridgeId: string,
  targetRid: string,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: identityKey(id),
        bridge: bridgeId,
        target: targetRid,
      }),
    )
    .digest('hex');
}

/** 载荷内容指纹：身份相同但载荷不同 => 冲突，而不是静默覆盖。 */
export function payloadHash(payload: Uint8Array): string {
  return createHash('sha256').update(payload).digest('hex');
}
