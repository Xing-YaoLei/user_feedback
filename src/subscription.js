/**
 * 订阅的两种可靠性模式：
 * - reliable：可靠订阅，消息必须按序确认；积压超配额时由 Broker 整体拒绝本次发布；
 * - temporary：临时订阅，容量紧张时允许按顺序跳过仍在等待的旧消息，跳过产生缺口范围。
 */
export const SubscriptionKind = Object.freeze({
  RELIABLE: 'reliable',
  TEMPORARY: 'temporary',
});

/**
 * 将序号并入缺口范围列表，相邻/相交的闭区间自动合并。
 * @param {{from:number,to:number}[]} gaps
 * @param {number} sequence
 */
function addGap(gaps, sequence) {
  let inserted = false;
  for (let i = 0; i < gaps.length; i += 1) {
    const gap = gaps[i];
    if (sequence < gap.from - 1) {
      gaps.splice(i, 0, { from: sequence, to: sequence });
      inserted = true;
      break;
    }
    if (sequence <= gap.to + 1) {
      gap.from = Math.min(gap.from, sequence);
      gap.to = Math.max(gap.to, sequence);
      inserted = true;
      break;
    }
  }
  if (!inserted) gaps.push({ from: sequence, to: sequence });

  // 合并可能因扩展而相邻的区间
  const merged = [];
  for (const gap of gaps) {
    const last = merged[merged.length - 1];
    if (last && gap.from <= last.to + 1) {
      last.to = Math.max(last.to, gap.to);
    } else {
      merged.push({ ...gap });
    }
  }
  return merged;
}

/**
 * Subscription —— 一条订阅的本地待处理队列。
 *
 * 待处理条目有两个状态：
 *   waiting：已发布、等待 receive 领取；
 *   claimed：已被 receive 领取、等待 ack 结清（慢订阅通常卡在这一步）。
 * 两类条目都在共享正文上持有引用；ack 或跳过后引用才释放。
 */
export class Subscription {
  /**
   * @param {string} id
   * @param {object} opts
   * @param {'reliable'|'temporary'} opts.kind
   * @param {number} opts.quotaBytes 该订阅“尚未结清字节数”的上限
   * @param {import('./store.js').MessageStore} opts.store
   * @param {import('./clock.js').Clock} opts.clock
   */
  constructor(id, { kind, quotaBytes, store, clock }) {
    if (!Object.values(SubscriptionKind).includes(kind)) {
      throw new Error(`未知订阅类型: ${kind}`);
    }
    this.id = id;
    this.kind = kind;
    this.quotaBytes = quotaBytes;
    this._store = store;
    this._clock = clock;
    /** @type {object[]} 按序号升序的待处理条目（waiting + claimed 混排） */
    this._pending = [];
    /** @type {Map<number, object>} 已领取未结清的条目 */
    this._claimed = new Map();
    /** @type {{from:number,to:number}[]} 临时订阅的消息缺口（闭区间，已合并） */
    this._gaps = [];
  }

  get gaps() {
    return this._gaps.map((g) => ({ ...g }));
  }

  /** 尚未结清的总字节 = 等待领取 + 已领取未确认。 */
  get outstandingBytes() {
    let total = 0;
    for (const entry of this._pending) total += entry.bytes;
    return total;
  }

  get waitingBytes() {
    let total = 0;
    for (const entry of this._pending) {
      if (!entry.claimed) total += entry.bytes;
    }
    return total;
  }

  get claimedBytes() {
    let total = 0;
    for (const entry of this._claimed.values()) total += entry.bytes;
    return total;
  }

  get pendingCount() {
    return this._pending.length;
  }

  get waitingCount() {
    return this._pending.length - this._claimed.size;
  }

  get claimedCount() {
    return this._claimed.size;
  }

  /** 最老一条待处理消息的入队时间；没有积压时为 null。 */
  get oldestEnqueuedAt() {
    return this._pending.length ? this._pending[0].enqueuedAt : null;
  }

  /** 最老积压消息相对于当前时钟的年龄（毫秒）。 */
  get oldestAgeMs() {
    if (!this._pending.length) return null;
    return this._clock.now() - this._pending[0].enqueuedAt;
  }

  /** 最老待处理消息的序号，用于定位“哪条订阅拖住了积压”。 */
  get oldestSequence() {
    return this._pending.length ? this._pending[0].sequence : null;
  }

  /**
   * 发布提交阶段调用：把一条消息追加到该订阅的等待队列，并在共享存储上挂引用。
   */
  enqueue(sequence, bytes, enqueuedAt) {
    this._pending.push({ sequence, bytes, enqueuedAt, claimed: false });
    this._store.attach(sequence);
  }

  /**
   * 领取最多 maxMessages 条等待中的消息（按发布顺序），状态 waiting -> claimed。
   * 已领取未 ack 的消息不会重复投递。
   * @returns {object[]} 投递描述符（含共享正文引用，不复制正文）
   */
  receive(maxMessages = 1) {
    if (!Number.isInteger(maxMessages) || maxMessages <= 0) {
      throw new Error('maxMessages 必须是正整数');
    }
    const deliveries = [];
    for (const entry of this._pending) {
      if (deliveries.length >= maxMessages) break;
      if (entry.claimed) continue;
      entry.claimed = true;
      this._claimed.set(entry.sequence, entry);
      const stored = this._store.getEntry(entry.sequence);
      deliveries.push({
        subscriptionId: this.id,
        sequence: entry.sequence,
        bytes: entry.bytes,
        enqueuedAt: entry.enqueuedAt,
        claimedAt: this._clock.now(),
        body: stored.body, // 同一份正文引用
      });
    }
    return deliveries;
  }

  /**
   * 结清一条已领取的消息，释放它在共享正文上的引用并移出待处理队列。
   */
  ack(sequence) {
    const claimed = this._claimed.get(sequence);
    if (!claimed) {
      throw new Error(`订阅 ${this.id} 没有已领取且未确认的消息 ${sequence}`);
    }
    this._claimed.delete(sequence);
    const idx = this._pending.indexOf(claimed);
    this._pending.splice(idx, 1);
    this._store.release(sequence);
  }

  /**
   * 临时订阅按顺序跳过仍在等待的旧消息（直到 throughSequence，含）。
   * 已领取的消息不能跳过——必须先 ack，避免跳过消费方正在处理的消息。
   * @returns {{skipped:number[], gaps:{from:number,to:number}[]}}
   */
  skipThrough(throughSequence) {
    if (this.kind !== SubscriptionKind.TEMPORARY) {
      throw new Error(`可靠订阅 ${this.id} 不允许跳过消息`);
    }
    const targets = [];
    for (const entry of this._pending) {
      if (entry.sequence > throughSequence) break;
      if (entry.claimed) {
        throw new Error(
          `消息 ${entry.sequence} 已被订阅 ${this.id} 领取，请先 ack 再跳过其后的旧消息`,
        );
      }
      targets.push(entry.sequence);
    }
    const skipped = this._skipEntries(targets);
    return { skipped, gaps: this.gaps };
  }

  /**
   * 容量规划：在不修改当前状态的前提下，计算为了让“现有积压 + 新消息字节”
   * 不超过配额，需要按顺序跳过哪些等待中的旧消息（贪心，从最老开始）。
   * 已领取的消息不能跳过，因此若领取中的字节本身已超额，返回 null 表示无法靠跳过满足。
   * @returns {number[]|null}
   */
  planAutoSkip(incomingBytes) {
    if (this.kind !== SubscriptionKind.TEMPORARY) return [];
    const claimed = this.claimedBytes;
    const waitingEntries = this._pending.filter((e) => !e.claimed);
    let waitingBytes = waitingEntries.reduce((sum, e) => sum + e.bytes, 0);

    if (claimed + waitingBytes + incomingBytes <= this.quotaBytes) return [];
    const toSkip = [];
    for (const entry of waitingEntries) {
      if (claimed + waitingBytes + incomingBytes <= this.quotaBytes) break;
      toSkip.push(entry.sequence);
      waitingBytes -= entry.bytes;
    }
    if (claimed + waitingBytes + incomingBytes > this.quotaBytes) return null;
    return toSkip;
  }

  /**
   * 内部：按给定序号跳过等待条目，释放共享存储引用并登记缺口。
   * @param {number[]} sequences
   * @returns {number[]}
   */
  _skipEntries(sequences) {
    const skipped = [];
    for (const sequence of sequences) {
      const idx = this._pending.findIndex((e) => e.sequence === sequence);
      if (idx === -1) continue;
      const entry = this._pending[idx];
      if (entry.claimed) throw new Error(`已领取的消息 ${sequence} 不能跳过`);
      this._pending.splice(idx, 1);
      this._store.release(sequence);
      this._gaps = addGap(this._gaps, sequence);
      skipped.push(sequence);
    }
    return skipped;
  }

  /**
   * 发布提交阶段执行自动跳过（与 planAutoSkip 配套），新消息因超限被丢弃时也登记缺口。
   * @param {number[]} sequences
   */
  applyAutoSkips(sequences) {
    return this._skipEntries(sequences);
  }

  /** 登记一条未入队的缺口（例如新消息本身超出临时订阅配额而被直接跳过）。 */
  recordGap(sequence) {
    this._gaps = addGap(this._gaps, sequence);
  }

  /**
   * 订阅积压快照，用于 Broker 的容量判断与排障报告。
   */
  stats() {
    return {
      subscriptionId: this.id,
      kind: this.kind,
      quotaBytes: this.quotaBytes,
      outstandingBytes: this.outstandingBytes,
      waitingBytes: this.waitingBytes,
      claimedBytes: this.claimedBytes,
      pendingCount: this.pendingCount,
      waitingCount: this.waitingCount,
      claimedCount: this.claimedCount,
      oldestSequence: this.oldestSequence,
      oldestEnqueuedAt: this.oldestEnqueuedAt,
      oldestAgeMs: this.oldestAgeMs,
      gaps: this.gaps,
    };
  }
}
