import { CapacityExceededError } from './errors.js';
import { SystemClock, Clock } from './clock.js';
import { MessageStore, byteSize } from './store.js';
import { Subscription, SubscriptionKind } from './subscription.js';

/**
 * Broker —— 带配额的进程内发布/订阅投递模块。
 *
 * 两级容量判断（发布是否被接收）：
 *   1. 单订阅级：按每条订阅“尚未结清的字节数”（waiting + claimed）判断。
 *      - reliable：现有积压 + 新消息超过配额 -> 本次发布整体返回容量不足（可重试）；
 *      - temporary：先按顺序跳过仍在等待的旧消息腾位置；即便跳过全部等待消息仍放不下，
 *        则该订阅跳过这条新消息并把它并入缺口范围，不影响其他订阅。
 *   2. 共享正文级：按共享正文存储的总字节判断。一份正文只存一次，是否腾得出空间
 *      取决于所有订阅（已领取或仍在等待）的引用：只有引用归零的正文才计入可回收空间。
 *
 * 失败语义：任一判断失败都在写入任何状态之前抛出 CapacityExceededError（整体回滚），
 * 错误携带判断时刻的快照且 retryable=true；重试时重新走一遍判断，依据的是重试时刻
 * （ack/skip/cleanup 之后）的真实积压，首次失败不会残留任何预留。
 */
export class Broker {
  /**
   * @param {object} [opts]
   * @param {number} [opts.sharedQuotaBytes] 共享正文总字节配额，默认不限
   * @param {Clock} [opts.clock] 可注入的可控时钟，默认系统时钟
   * @param {number} [opts.slowThresholdMs] 判定慢订阅的最老积压年龄阈值
   */
  constructor({ sharedQuotaBytes = Infinity, clock, slowThresholdMs = 1000 } = {}) {
    this._store = new MessageStore({ sharedQuotaBytes });
    this._clock = clock ?? new SystemClock();
    this.slowThresholdMs = slowThresholdMs;
    /** @type {Map<string, Subscription>} */
    this._subscriptions = new Map();
    this._nextSequence = 1;
    this._published = 0;
    this._rejected = 0;
  }

  /**
   * 注册订阅。新订阅只会收到注册成功之后发布的消息。
   * @param {string} id
   * @param {object} [opts]
   * @param {'reliable'|'temporary'} [opts.kind='reliable']
   * @param {number} [opts.quotaBytes=Infinity] 该订阅尚未结清字节数的上限
   */
  subscribe(id, { kind = SubscriptionKind.RELIABLE, quotaBytes = Infinity } = {}) {
    if (this._subscriptions.has(id)) {
      throw new Error(`订阅 ${id} 已存在`);
    }
    const sub = new Subscription(id, { kind, quotaBytes, store: this._store, clock: this._clock });
    this._subscriptions.set(id, sub);
    return sub.stats();
  }

  /**
   * 注销订阅：释放它在所有共享正文上的引用（引用归零的正文随后可被 cleanup 回收）。
   */
  unsubscribe(id) {
    const sub = this._requireSub(id);
    for (const entry of [...sub._pending]) {
      this._store.release(entry.sequence);
    }
    this._subscriptions.delete(id);
  }

  listSubscriptionIds() {
    return [...this._subscriptions.keys()];
  }

  /**
   * 发布一条消息。
   * @param {string|Buffer} body 消息正文（字符串按 UTF-8 计字节，Buffer 按实际字节）
   * @returns {{sequence:number, bytes:number, deliveredTo:string[], skippedFor:string[], gapsBySubscription:object}}
   * @throws {CapacityExceededError} 可靠订阅超配额或共享正文配额不足（可重试，已整体回滚）
   */
  publish(body) {
    const bytes = byteSize(body);
    const sequence = this._nextSequence; // 仅预读；失败不自增、不占号
    const enqueuedAt = this._clock.now();

    // ---- 阶段一：纯预判，不修改任何状态 ----
    const plan = new Map(); // subscriptionId -> { skips:number[], dropNew:boolean }
    const planningReleases = new Set();

    for (const sub of this._subscriptions.values()) {
      if (sub.kind === SubscriptionKind.RELIABLE) {
        if (sub.outstandingBytes + bytes > sub.quotaBytes) {
          this._rejected += 1;
          throw new CapacityExceededError({
            reason: 'subscription-quota',
            sequence,
            bodyBytes: bytes,
            subscriptionId: sub.id,
            snapshot: this._snapshot(),
          });
        }
        plan.set(sub.id, { skips: [], dropNew: false });
      } else {
        const skips = sub.planAutoSkip(bytes);
        if (skips === null) {
          // 跳过全部等待消息后仍放不下（通常是已领取未 ack 的字节已占满）：
          // 临时订阅直接跳过这条新消息，登记缺口，不阻塞发布。
          plan.set(sub.id, { skips: [], dropNew: true });
        } else {
          plan.set(sub.id, { skips, dropNew: false });
          for (const seq of skips) planningReleases.add(seq);
        }
      }
    }

    // 共享正文配额：按提交后的总占用判断。
    // - 钉住字节（live）：其他订阅已领取或仍在等待的引用，清理动不了；
    // - 临时订阅本次计划释放的引用：相关正文引用归零后转为可回收，空间可被新发布覆盖；
    // - 已经是垃圾的可回收字节：同样可被覆盖（必要时先 cleanup 再重试）。
    const estimate = this._store.estimateReclaim(planningReleases);
    const projectedTotalBytes =
      estimate.liveAfterPlan + estimate.reclaimableAfterPlan + bytes;
    if (projectedTotalBytes > this._store.sharedQuotaBytes) {
      this._rejected += 1;
      throw new CapacityExceededError({
        reason: 'shared-quota',
        sequence,
        bodyBytes: bytes,
        snapshot: this._snapshot(planningReleases),
      });
    }

    // ---- 阶段二：提交。预判阶段未改过状态，因此不存在需要撤销的副作用 ----
    this._store.put({ sequence, body, bytes, enqueuedAt });
    const deliveredTo = [];
    const skippedFor = [];
    const gapsBySubscription = {};

    for (const sub of this._subscriptions.values()) {
      const action = plan.get(sub.id);
      if (action.skips.length) sub.applyAutoSkips(action.skips);

      if (action.dropNew) {
        sub.recordGap(sequence);
        skippedFor.push(sub.id);
      } else {
        sub.enqueue(sequence, bytes, enqueuedAt);
        deliveredTo.push(sub.id);
      }
      gapsBySubscription[sub.id] = sub.gaps;
    }

    this._nextSequence += 1;
    this._published += 1;
    return { sequence, bytes, deliveredTo, skippedFor, gapsBySubscription };
  }

  /**
   * 为指定订阅领取消息（按发布顺序，已领取未 ack 的不会重复投递）。
   */
  receive(subscriptionId, maxMessages = 1) {
    return this._requireSub(subscriptionId).receive(maxMessages);
  }

  /** 结清一条已领取的消息，释放共享正文引用。 */
  ack(subscriptionId, sequence) {
    this._requireSub(subscriptionId).ack(sequence);
  }

  /**
   * 临时订阅按顺序跳过 throughSequence（含）之前仍在等待的旧消息，返回缺口范围。
   */
  skipThrough(subscriptionId, throughSequence) {
    return this._requireSub(subscriptionId).skipThrough(throughSequence);
  }

  /**
   * 评估现在执行 cleanup 能腾出多少空间（不执行清理）。
   * 可回收的前提是引用归零——其他订阅已领取或仍在等待的引用会继续钉住正文。
   */
  estimateCleanup() {
    const pinned = [];
    for (const entry of this._store._entries.values()) {
      if (entry.refs > 0) {
        pinned.push({
          sequence: entry.sequence,
          bytes: entry.bytes,
          refs: entry.refs,
          heldBy: this._holdersOf(entry.sequence),
        });
      }
    }
    return {
      reclaimableBytes: this._store.reclaimableBytes,
      liveBytes: this._store.liveBytes,
      totalBytes: this._store.totalBytes,
      pinnedBodies: pinned,
    };
  }

  /**
   * 真正回收引用归零的正文。
   * @returns {{freedBytes:number, freedSequences:number[]}}
   */
  cleanup() {
    return this._store.cleanup();
  }

  /**
   * 各订阅积压报告：谁的未结清字节最多、最老消息多老，一眼看出谁拖住了积压。
   */
  getBacklogReport() {
    const subscriptions = [...this._subscriptions.values()].map((sub) => sub.stats());
    subscriptions.sort((a, b) => {
      if (b.outstandingBytes !== a.outstandingBytes) {
        return b.outstandingBytes - a.outstandingBytes;
      }
      return (b.oldestAgeMs ?? -1) - (a.oldestAgeMs ?? -1);
    });
    const slow = subscriptions.filter(
      (s) => s.oldestAgeMs !== null && s.oldestAgeMs >= this.slowThresholdMs,
    );
    return {
      shared: this._store.snapshot(),
      slowThresholdMs: this.slowThresholdMs,
      slowSubscriptions: slow,
      subscriptions,
    };
  }

  /**
   * 完整容量快照（含成功/拒绝计数），可用于重试前核对积压变化。
   */
  getStats() {
    return {
      published: this._published,
      rejected: this._rejected,
      nextSequence: this._nextSequence,
      ...this._snapshot(),
    };
  }

  _holdersOf(sequence) {
    const holders = [];
    for (const sub of this._subscriptions.values()) {
      const entry = sub._pending.find((e) => e.sequence === sequence);
      if (entry) holders.push({ subscriptionId: sub.id, state: entry.claimed ? 'claimed' : 'waiting' });
    }
    return holders;
  }

  _snapshot(planningReleases = new Set()) {
    return {
      shared: this._store.snapshot(planningReleases),
      subscriptions: Object.fromEntries(
        [...this._subscriptions.values()].map((sub) => [sub.id, sub.stats()]),
      ),
    };
  }

  _requireSub(id) {
    const sub = this._subscriptions.get(id);
    if (!sub) throw new Error(`订阅 ${id} 不存在`);
    return sub;
  }
}

export { CapacityExceededError } from './errors.js';
export { SystemClock, FakeClock, Clock } from './clock.js';
export { SubscriptionKind } from './subscription.js';
export { byteSize } from './store.js';
