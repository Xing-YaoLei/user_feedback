/**
 * 本地合成传输适配器:模拟乱序、重复、延迟的传输,
 * 并收集全节点事件轨迹(发送/接收/记录截面),供测试复验切面。
 *
 * 传输代次(generation):模拟真实集群重建后换新连接。bumpGeneration()
 * 切换代次并清退旧连接队列(被清退报文可再用 deliverStale() 模拟迟到包);
 * 节点恢复到新代次后,任何旧代次报文都会在 receive 入口被丢弃;
 * replayInTransit() 则把快照在途消息重打当代次后按通道原序补投。
 */
import type {
  BusinessMessage,
  NodeEvent,
  NodeId,
  Payload,
  RoundId,
  SnapshotNode,
  SnapshotResult,
  Transport,
  WireMessage,
} from './snapshot.ts';

export interface InflightItem {
  from: NodeId;
  to: NodeId;
  msg: WireMessage;
}

export interface TraceEvent {
  index: number;
  node: NodeId;
  type: NodeEvent['type'];
  round?: RoundId;
  to?: NodeId;
  from?: NodeId;
  seq?: number;
  rounds?: RoundId[];
  payload?: Payload;
  gen?: number;
  expectedGen?: number;
}

/** 确定性伪随机数生成器(mulberry32) */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Harness implements Transport {
  readonly inflight: InflightItem[] = [];
  readonly trace: TraceEvent[] = [];
  private readonly nodes = new Map<NodeId, SnapshotNode>();
  /** 当前传输代次:重建后调用 bumpGeneration() 切换,旧连接消息随之过期 */
  private gen = 0;

  get generation(): number {
    return this.gen;
  }

  /**
   * 切换到新的传输代次(模拟重建后换新连接),并清退仍在旧连接上排队的消息。
   * 被清退的消息作为返回值交给调用方:可用于随后模拟“旧连接迟到包”,
   * 恢复后的节点因代次不符会将其丢弃(stale-generation 事件)。
   * 快照在途消息的补投不依赖该队列,由 replayInTransit() 按原序独立重放。
   */
  bumpGeneration(): { generation: number; retired: InflightItem[] } {
    this.gen += 1;
    const retired = this.inflight.splice(0, this.inflight.length);
    return { generation: this.gen, retired };
  }

  register(node: SnapshotNode): void {
    this.nodes.set(node.id, node);
  }

  /** 节点事件轨迹收集器 */
  eventSink(nodeId: NodeId): (e: NodeEvent) => void {
    return (e) => {
      this.trace.push({ index: this.trace.length, node: nodeId, ...e } as TraceEvent);
    };
  }

  /** Transport 实现:不直接投递,进入在途队列(可延迟、乱序、重复) */
  send(from: NodeId, to: NodeId, msg: WireMessage): void {
    this.inflight.push({ from, to, msg });
  }

  findInflight(pred: (item: InflightItem) => boolean): number[] {
    const out: number[] = [];
    this.inflight.forEach((it, i) => {
      if (pred(it)) out.push(i);
    });
    return out;
  }

  /** 投递指定下标的在途消息,copies > 1 时模拟重复投递 */
  deliverAt(index: number, copies = 1): void {
    const [item] = this.inflight.splice(index, 1);
    if (!item) throw new Error(`no inflight message at index ${index}`);
    const node = this.nodes.get(item.to);
    if (!node) throw new Error(`unknown node ${item.to}`);
    for (let i = 0; i < copies; i++) node.receive(item.msg);
  }

  /** 投递第一条匹配的在途消息 */
  deliverOne(pred: (item: InflightItem) => boolean, copies = 1): boolean {
    const i = this.inflight.findIndex(pred);
    if (i < 0) return false;
    this.deliverAt(i, copies);
    return true;
  }

  /** 投递当前所有匹配的在途消息,返回投递条数 */
  deliverWhere(pred: (item: InflightItem) => boolean, copies = 1): number {
    const idxs = this.findInflight(pred);
    for (const i of [...idxs].sort((a, b) => b - a)) this.deliverAt(i, copies);
    return idxs.length;
  }

  /**
   * 投递全部在途消息(投递过程中产生的新消息也会被投递)。
   * 传入 seed 时按确定性随机顺序投递,dupProb 控制重复投递比例。
   */
  flush(opts: { seed?: number; dupProb?: number } = {}): void {
    const rand = opts.seed !== undefined ? mulberry32(opts.seed) : null;
    let guard = 0;
    while (this.inflight.length > 0) {
      if (++guard > 100000) throw new Error('flush did not terminate');
      const i = rand ? Math.floor(rand() * this.inflight.length) : 0;
      const copies = rand && opts.dupProb && rand() < opts.dupProb ? 2 : 1;
      this.deliverAt(i, copies);
    }
  }

  /**
   * 按一份完整快照补投全部在途业务消息:每条通道按 seq 原序(升序)投递,
   * 消息重打当前传输代次(使其能被恢复后的节点接受),并清空轮次标记
   * (恢复后不存在任何活动轮次,旧标记不应触发补做截面)。
   * 节点侧仍按 (from, seq) 去重,重复补投不会产生第二次业务效果。
   * 返回实际补投的业务消息条数。
   */
  replayInTransit(result: SnapshotResult): number {
    const deliveries: Array<{ to: NodeId; msg: BusinessMessage }> = [];
    for (const key of Object.keys(result.channels)) {
      const rec = result.channels[key];
      for (const m of [...rec.messages].sort((a, b) => a.seq - b.seq)) {
        deliveries.push({
          to: rec.to,
          msg: {
            kind: 'business',
            from: rec.from,
            seq: m.seq,
            rounds: [],
            payload: m.payload,
            gen: this.gen,
          },
        });
      }
    }
    for (const d of deliveries) {
      const node = this.nodes.get(d.to);
      if (!node) throw new Error(`unknown node ${d.to}`);
      node.receive(d.msg);
    }
    return deliveries.length;
  }

  /**
   * 模拟旧连接上的迟到包:不改动消息原有代次直接投递。
   * 恢复后的节点因代次不符会将其丢弃(stale-generation 事件)。
   */
  deliverStale(item: InflightItem): void {
    const node = this.nodes.get(item.to);
    if (!node) throw new Error(`unknown node ${item.to}`);
    node.receive(item.msg);
  }
}
