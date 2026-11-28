import { identityKey, type OriginalIdentity } from './identity.ts';

/** 投递到本地总线的事件。显示名仅用于展示，去重身份仍是原始身份。 */
export interface BusMessage {
  readonly identity: OriginalIdentity;
  readonly localTopicStableId: string;
  readonly displayName: string;
  readonly payload: Uint8Array;
  readonly visitedPath: readonly string[];
}

/**
 * 本地总线。内核保证：对同一个 (原始身份, 本地主题稳定 ID) 复合键，
 * `publish` 只会被调用一次——多路径到达只合并转发进度。
 */
export interface LocalBus {
  publish(message: BusMessage): void;
}

/**
 * 记录式总线，供测试与适配器层观察实际投递。
 * 内置复合键幂等：即使崩溃恢复触发重投，每个复合键也只入总线一次。
 */
export class RecordingBus implements LocalBus {
  readonly messages: BusMessage[] = [];
  private readonly seen = new Set<string>();

  publish(message: BusMessage): void {
    const key = `${identityKey(message.identity)}::${message.localTopicStableId}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.messages.push(message);
  }
}
