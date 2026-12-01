/**
 * 可控时钟。
 * - SystemClock：真实时间（CLI / 生产使用）。
 * - ManualClock：测试与演示使用，可设定绝对时间或推进时间，
 *   让保留期回收、版本更新时序完全确定、可重复。
 */

export class SystemClock {
  now() {
    return Date.now();
  }
  iso(ms = this.now()) {
    return new Date(ms).toISOString();
  }
}

export class ManualClock {
  /**
   * @param {number} start 起始 epoch 毫秒
   */
  constructor(start = 0) {
    this.t = Number.isFinite(start) ? start : 0;
  }
  now() {
    return this.t;
  }
  set(ms) {
    this.t = Number(ms);
    return this;
  }
  /** 推进毫秒，返回推进后的时间 */
  advance(ms) {
    this.t += Number(ms);
    return this.t;
  }
  iso(ms = this.t) {
    return new Date(ms).toISOString();
  }
}

/** 把命令行/输入中的时间描述解析为 epoch 毫秒（纯数字按毫秒，否则按 ISO 日期） */
export function parseTime(value, fallback = Date.now()) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const s = String(value).trim();
  if (/^\d+$/.test(s)) return Number(s);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : fallback;
}
