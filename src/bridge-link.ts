import type { BridgeEnvelope } from './envelope.ts';
import type { TargetAdapter } from './adapter.ts';
import type { BridgeKernel } from './kernel.ts';

/**
 * 进程内桥链接适配器：把本内核的一个转发方向接到对端内核的桥接收口。
 *
 * 它本身仍遵守 TargetAdapter 的幂等契约（按稳定转发 ID 去重）。
 *
 * @param bridgeId     本内核侧使用的桥 ID（须在本内核会话配置中）
 * @param remoteKernel 对端内核
 * @param remoteBridgeId 对端侧使用的桥 ID（同一座桥两端的本地 ID 可不同）
 * @param targetRid    目标主题稳定资源 ID（内核会把它放在信封路径末端）
 * @param incomingRid  对端桥固定映射表里的入站键（receive 的查找键）
 */
export class BridgeLinkAdapter implements TargetAdapter {
  private readonly seen = new Set<string>();
  /** 每次实际接纳的转发 ID（去重命中不计入），供轨迹断言。 */
  readonly acceptedForwardIds: string[] = [];
  readonly bridgeId: string;
  readonly targetRid: string;
  readonly incomingRid: string;
  private readonly remoteKernel: BridgeKernel;
  private readonly remoteBridgeId: string;

  constructor(
    bridgeId: string,
    remoteKernel: BridgeKernel,
    remoteBridgeId: string,
    targetRid: string,
    incomingRid: string,
  ) {
    this.bridgeId = bridgeId;
    this.remoteKernel = remoteKernel;
    this.remoteBridgeId = remoteBridgeId;
    this.targetRid = targetRid;
    this.incomingRid = incomingRid;
  }

  accept(forwardId: string, envelope: BridgeEnvelope): boolean {
    if (this.seen.has(forwardId)) return false;
    this.seen.add(forwardId);

    // 信封路径只含此前已访问资源；目标资源不得已在其中，
    // 否则内核的邻接调和本应把该方向拦成回环，到这里属于布线缺陷。
    if (envelope.visitedPath.includes(this.targetRid)) {
      throw new Error(
        `桥 ${this.bridgeId} 布线错误：目标 ${this.targetRid} 已在访问路径中，应被判为回环`,
      );
    }

    const next: BridgeEnvelope = {
      // 原始身份原样透传，桥从不重铸身份。
      identity: envelope.identity,
      payload: envelope.payload,
      visitedPath: [...envelope.visitedPath],
    };
    this.remoteKernel.receive(this.remoteBridgeId, this.incomingRid, next);
    this.acceptedForwardIds.push(forwardId);
    return true;
  }
}
