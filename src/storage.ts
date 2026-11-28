import {
  renameSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from 'node:fs';
import type { OriginalIdentity } from './identity.ts';

/**
 * 本地接纳记录。复合键 = 原始身份 + 本地主题稳定 ID：
 * - 同一事件经多条桥路径落到同一本地主题：只入总线一次，仅合并转发进度；
 * - 两个不同来源主题即使显示名相同：本地稳定 ID 不同 => 各自保留；
 * - 身份相同但载荷哈希不同：冲突。
 */
export interface StoredDelivery {
  readonly identity: OriginalIdentity;
  readonly identityKey: string;
  readonly localTopicStableId: string;
  readonly localDisplayName: string;
  readonly payloadBase64: string;
  readonly payloadHash: string;
  /** 已访问资源路径的并集（按首次出现顺序，去重）。 */
  visitedUnion: string[];
  /** 所有到达过本记录的桥（转发轨迹审计用）。 */
  arrivedViaBridges: string[];
  conflict: boolean;
  deliveredToBus: boolean;
  readonly firstSeen: number;
}

export type ForwardStatus = 'pending' | 'acked';

/** 转发待办/已确认方向。stableForwardId 是目标侧幂等键。 */
export interface StoredForward {
  readonly forwardId: string;
  readonly identity: OriginalIdentity;
  readonly identityKey: string;
  readonly bridgeId: string;
  readonly targetRid: string;
  readonly localTopicStableId: string;
  /** 发出时信封携带的已访问路径（目标 rid 已追加在末尾）。 */
  outgoingPath: string[];
  status: ForwardStatus;
  readonly createdAt: number;
  ackedAt: number | null;
}

/** 回环记录：目标已在已访问路径中，该方向停止，不再产生转发待办。 */
export interface StoredLoop {
  readonly identityKey: string;
  readonly bridgeId: string;
  readonly targetRid: string;
  readonly atPath: string[];
  readonly detectedAt: number;
}

export interface KernelState {
  deliveries: StoredDelivery[];
  forwards: StoredForward[];
  loops: StoredLoop[];
}

export function emptyState(): KernelState {
  return { deliveries: [], forwards: [], loops: [] };
}

/**
 * 状态存储抽象。`save` 必须是原子的：本地接纳与由它派生出的全部
 * 转发待办在同一次 save 里落盘成功之后，内核才会确认输入。
 */
export interface StateStore {
  load(): KernelState;
  save(state: KernelState): void;
}

/** JSON 文件存储：先写临时文件再 rename，保证单次落盘原子可见。 */
export class JsonFileStore implements StateStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  load(): KernelState {
    if (!existsSync(this.filePath)) return emptyState();
    const raw = readFileSync(this.filePath, 'utf8');
    const parsed = JSON.parse(raw) as KernelState;
    return {
      deliveries: parsed.deliveries ?? [],
      forwards: parsed.forwards ?? [],
      loops: parsed.loops ?? [],
    };
  }

  save(state: KernelState): void {
    const tmp = `${this.filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, this.filePath);
  }
}

/**
 * 故障注入存储：在指定的第 N 次 save 时抛错（用于模拟“确认丢失”——
 * 目标侧可能已经接纳，但本地状态没来得及落盘）。
 */
export class FailOnSaveStore implements StateStore {
  private calls = 0;
  private readonly inner: StateStore;
  private readonly failOnCall: number;

  constructor(inner: StateStore, failOnCall: number) {
    this.inner = inner;
    this.failOnCall = failOnCall;
  }

  load(): KernelState {
    return this.inner.load();
  }

  save(state: KernelState): void {
    this.calls += 1;
    if (this.calls === this.failOnCall) {
      throw new Error(`FailOnSaveStore: 注入的第 ${this.calls} 次落盘失败`);
    }
    this.inner.save(state);
  }
}

export function base64Encode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

export function base64Decode(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, 'base64'));
}
