import type { BridgeEnvelope } from './envelope.ts';

/**
 * 目标适配器：一个桥方向对应一个适配器实例。
 *
 * 内核按 `stableForwardId` 驱动转发；适配器必须对同一 forwardId 幂等：
 * 重启或确认丢失导致的重复补发，在目标侧只接纳一次。
 */
export interface TargetAdapter {
  readonly bridgeId: string;
  /**
   * 该适配器专属的目标资源。若一座桥有多个转发方向，每个方向各自实现
   * 一个适配器并返回不同 targetRid；单方向适配器可不实现（退回邻接推导）。
   */
  readonly targetRid?: string;
  /**
   * 接纳一个转发方向。
   * @returns true=本次实际接纳；false=该 forwardId 此前已接纳（去重命中）。
   */
  accept(forwardId: string, envelope: BridgeEnvelope): boolean;
}

/** 基础记录适配器：内存幂等表 + 接纳轨迹，便于断言。 */
export class RecordingAdapter implements TargetAdapter {
  readonly bridgeId: string;
  readonly acceptedForwardIds: string[] = [];
  readonly seenEnvelopes: BridgeEnvelope[] = [];
  private readonly seen = new Set<string>();

  constructor(bridgeId: string) {
    this.bridgeId = bridgeId;
  }

  accept(forwardId: string, envelope: BridgeEnvelope): boolean {
    if (this.seen.has(forwardId)) return false;
    this.seen.add(forwardId);
    this.acceptedForwardIds.push(forwardId);
    this.seenEnvelopes.push(envelope);
    return true;
  }
}

/**
 * 故障适配器：前 `failTimes` 次新接纳都抛错（模拟对端暂时不可用）。
 * 幂等语义保持不变——一旦某次成功，后续同 forwardId 直接返回 false。
 */
export class FlakyAdapter extends RecordingAdapter {
  private attempts = 0;
  private readonly failTimes: number;

  constructor(bridgeId: string, failTimes: number) {
    super(bridgeId);
    this.failTimes = failTimes;
  }

  override accept(forwardId: string, envelope: BridgeEnvelope): boolean {
    if (this.acceptedForwardIds.includes(forwardId)) return false;
    this.attempts += 1;
    if (this.attempts <= this.failTimes) {
      throw new Error(`FlakyAdapter: 第 ${this.attempts} 次接纳失败`);
    }
    return super.accept(forwardId, envelope);
  }
}
