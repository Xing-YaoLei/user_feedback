/**
 * 计算消息正文在共享存储中占用的字节数。
 * 字符串按 UTF-8 字节计，Buffer 按实际字节计。
 * @param {string|Buffer} body
 * @returns {number}
 */
export function byteSize(body) {
  if (Buffer.isBuffer(body)) return body.length;
  return Buffer.byteLength(String(body), 'utf8');
}

/**
 * MessageStore —— 共享消息正文存储。
 *
 * 一份正文只存一次（按发布序号唯一标识），各订阅只持有引用而不复制正文。
 * 每个条目维护引用计数：
 *   - 引用 > 0：仍被至少一条订阅的待处理条目（等待或已领取）钉住，不可回收；
 *   - 引用 = 0：没有任何订阅需要它，成为可回收垃圾，cleanup 时真正删除并释放字节。
 *
 * 这样“评估清理能腾出多少空间”时，会区分：
 *   - liveBytes：仍被引用钉住、清理无法腾出的字节（含其他订阅已领取/仍在等待的引用）；
 *   - reclaimableBytes：引用已归零、清理可立即腾出的字节。
 */
export class MessageStore {
  /**
   * @param {object} [opts]
   * @param {number} [opts.sharedQuotaBytes=Infinity] 共享正文总字节配额
   */
  constructor({ sharedQuotaBytes = Infinity } = {}) {
    this.sharedQuotaBytes = sharedQuotaBytes;
    /** @type {Map<number, object>} 序号 -> 存储条目 */
    this._entries = new Map();
    this._liveBytes = 0;
    this._reclaimableBytes = 0;
  }

  /** 仍被引用钉住的总字节（清理动不了的部分）。 */
  get liveBytes() {
    return this._liveBytes;
  }

  /** 引用已归零、调用 cleanup 可腾出的总字节。 */
  get reclaimableBytes() {
    return this._reclaimableBytes;
  }

  /** 当前占用的全部字节 = 钉住 + 待回收。 */
  get totalBytes() {
    return this._liveBytes + this._reclaimableBytes;
  }

  has(sequence) {
    return this._entries.has(sequence);
  }

  getEntry(sequence) {
    return this._entries.get(sequence);
  }

  /**
   * 写入一份新正文，初始引用计数为 0（由后续 attach 增加引用）。
   * @returns {object} 存储条目
   */
  put({ sequence, body, bytes, enqueuedAt }) {
    if (this._entries.has(sequence)) {
      throw new Error(`消息序号 ${sequence} 已存在于共享存储`);
    }
    const entry = { sequence, body, bytes, enqueuedAt, refs: 0, reclaimable: false };
    this._entries.set(sequence, entry);
    this._reclaimableBytes += bytes; // 尚无引用，先计入可回收
    entry.reclaimable = true;
    return entry;
  }

  /**
   * 增加一条订阅引用（订阅把消息放入待处理队列时调用）。
   * 最后一个引用加上时，条目从“可回收”变为“被钉住”。
   */
  attach(sequence) {
    const entry = this._entries.get(sequence);
    if (!entry) throw new Error(`消息序号 ${sequence} 不在共享存储中`);
    if (entry.refs === 0) {
      this._reclaimableBytes -= entry.bytes;
      this._liveBytes += entry.bytes;
      entry.reclaimable = false;
    }
    entry.refs += 1;
  }

  /**
   * 释放一条订阅引用（订阅确认或跳过该消息时调用）。
   * 引用归零时条目不会立刻删除，而是转为可回收，等待 cleanup 统一清理，
   * 以便在清理前准确评估“能腾出多少空间”。
   */
  release(sequence) {
    const entry = this._entries.get(sequence);
    if (!entry) throw new Error(`消息序号 ${sequence} 不在共享存储中`);
    if (entry.refs <= 0) throw new Error(`消息序号 ${sequence} 引用计数已为 0`);
    entry.refs -= 1;
    if (entry.refs === 0) {
      this._liveBytes -= entry.bytes;
      this._reclaimableBytes += entry.bytes;
      entry.reclaimable = true;
    }
  }

  /**
   * 真正删除引用已归零的条目，返回本次腾出的字节数。
   * @returns {{freedBytes:number, freedSequences:number[]}}
   */
  cleanup() {
    let freedBytes = 0;
    const freedSequences = [];
    for (const [sequence, entry] of this._entries) {
      if (entry.refs === 0) {
        freedBytes += entry.bytes;
        freedSequences.push(sequence);
        this._entries.delete(sequence);
      }
    }
    this._reclaimableBytes -= freedBytes;
    return { freedBytes, freedSequences };
  }

  /**
   * 在“假设 skipping 中的条目都会释放引用”的前提下，预测清理可腾出的字节。
   * 用于发布前的容量预判：临时订阅为腾位置跳过旧消息时，跳过发生在提交阶段，
   * 但共享配额判断需要提前把这部分即将释放的空间算进去。
   *
   * 关键：只有引用归零后才真正可回收；被其他订阅等待/领取而钉住的正文不会被计入。
   *
   * @param {Set<number>} planningReleases 计划释放引用的消息序号
   * @returns {{reclaimableNow:number, reclaimableAfterPlan:number, liveAfterPlan:number}}
   */
  estimateReclaim(planningReleases = new Set()) {
    let additional = 0;
    for (const sequence of planningReleases) {
      const entry = this._entries.get(sequence);
      if (entry && entry.refs === 1) {
        // 当前唯一引用即将被释放 -> 归零 -> 整份正文变得可回收
        additional += entry.bytes;
      }
      // refs > 1：其他订阅仍在等待或已领取，正文继续被钉住，清理腾不出来
    }
    return {
      reclaimableNow: this._reclaimableBytes,
      reclaimableAfterPlan: this._reclaimableBytes + additional,
      liveAfterPlan: this._liveBytes - additional,
    };
  }

  /**
   * 共享存储容量快照。
   * @param {Set<number>} [planningReleases]
   */
  snapshot(planningReleases = new Set()) {
    const est = this.estimateReclaim(planningReleases);
    return {
      quotaBytes: this.sharedQuotaBytes,
      liveBytes: this._liveBytes,
      reclaimableBytes: this._reclaimableBytes,
      totalBytes: this.totalBytes,
      plannedReclaimableBytes: est.reclaimableAfterPlan,
      availableBytes:
        this.sharedQuotaBytes === Infinity
          ? Infinity
          : Math.max(0, this.sharedQuotaBytes - this._liveBytes + est.reclaimableAfterPlan),
      entries: this._entries.size,
    };
  }
}
