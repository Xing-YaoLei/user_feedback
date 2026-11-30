/**
 * 轨迹日志：记录控制面与数据面的关键事件，
 * 供演示与断言提取「撤销传播实际域序列」「数据转发实际域序列」。
 */
import type { KeyedForwardTrace } from './types.ts';

export interface TraceEvent {
  /** 仿真逻辑时间（毫秒） */
  readonly time: number;
  /** 事件发生域 */
  readonly domain: string;
  readonly type:
    | 'announce-sent'
    | 'announce-accepted'
    | 'announce-rejected'
    | 'withdraw-sent'
    | 'withdraw-accepted'
    | 'withdraw-rejected'
    | 'route-selected'
    | 'route-withdrawn'
    | 'session-up'
    | 'session-down'
    | 'restart'
    | 'summary-sent'
    | 'request-sent'
    | 'forward';
  readonly destination?: string;
  readonly peer?: string;
  readonly path?: readonly string[];
  readonly reason?: string;
  readonly extra?: Record<string, number | string | boolean>;
}

export class TraceLog {
  private readonly events: TraceEvent[] = [];

  append(ev: TraceEvent): void {
    this.events.push(ev);
  }

  all(): readonly TraceEvent[] {
    return this.events;
  }

  byType(type: TraceEvent['type']): readonly TraceEvent[] {
    return this.events.filter((e) => e.type === type);
  }

  /**
   * 提取某目的地撤销传播的实际域序列：
   * 按时间顺序排列首次发送/接收撤销的域（去重保持首次出现顺序）。
   */
  withdrawPropagationSequence(destination: string): string[] {
    const seq: string[] = [];
    const seen = new Set<string>();
    for (const ev of this.events) {
      if (ev.destination !== destination) continue;
      if (ev.type !== 'withdraw-sent' && ev.type !== 'withdraw-accepted') continue;
      const domains = [ev.domain];
      if (ev.peer !== undefined && ev.type === 'withdraw-sent') domains.push(ev.peer);
      for (const d of domains) {
        if (!seen.has(d)) {
          seen.add(d);
          seq.push(d);
        }
      }
    }
    return seq;
  }

  /** 数据转发轨迹（forward 事件按时间顺序的域跳转） */
  forwardTraces(destination: string): readonly string[][] {
    const out: string[][] = [];
    for (const ev of this.events) {
      if (ev.type === 'forward' && ev.destination === destination && ev.extra?.step !== undefined) {
        const idx = Number(ev.extra.step);
        const attempt = Number(ev.extra.attempt ?? 0);
        if (!out[attempt]) out[attempt] = [];
        out[attempt][idx] = ev.domain;
      }
    }
    return out.filter((t) => t !== undefined).map((t) => t);
  }

  /**
   * 事件键转发轨迹：按 (destination, eventKey) 合成，一次转发一条轨迹。
   * 同一目的地不同事件键的轨迹互不混淆，便于断言「键的轨迹是否保持」。
   */
  keyedForwardTraces(destination: string): readonly KeyedForwardTrace[] {
    const map = new Map<
      string,
      { key: string | undefined; attempt: number; steps: Map<number, string> }
    >();
    for (const ev of this.events) {
      if (ev.type !== 'forward' || ev.destination !== destination) continue;
      if (ev.extra?.step === undefined) continue;
      const rawKey = ev.extra.eventKey;
      const eventKey = rawKey === undefined ? undefined : String(rawKey);
      const attempt = Number(ev.extra.attempt ?? 0);
      const mapKey = `${eventKey ?? '\u0000plain'}\u0001${attempt}`;
      let entry = map.get(mapKey);
      if (!entry) {
        entry = { key: eventKey, attempt, steps: new Map() };
        map.set(mapKey, entry);
      }
      entry.steps.set(Number(ev.extra.step), ev.domain);
    }
    const out: KeyedForwardTrace[] = [];
    for (const entry of map.values()) {
      const max = Math.max(...entry.steps.keys());
      const trace: string[] = [];
      for (let i = 0; i <= max; i++) {
        const dom = entry.steps.get(i);
        if (dom === undefined) break;
        trace.push(dom);
      }
      out.push({ destination, eventKey: entry.key, attempt: entry.attempt, trace });
    }
    return out;
  }

  reset(): void {
    this.events.length = 0;
  }
}
