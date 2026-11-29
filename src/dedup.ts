/**
 * shared-dedup-window — 多 Worker 共享内存去重窗。
 *
 * 多个 Node.js Worker 通过同一块 SharedArrayBuffer 登记 32 位序号，
 * 每条消息得到唯一的首次接纳决定：accept / duplicate / too-old /
 * session-invalid / ambiguous / need-new-session。
 *
 * 设计要点
 * ========
 * 序号模型：
 *  - 每个会话(session)从扩展序号 0 开始；扩展序号是非负有符号 64 位整数，
 *    持续跨越 32 位回绕；在达到 2^63-1 之前模块返回 need-new-session 要求换会话。
 *  - 模块内部维护一个跨会话单调递增的"全局序号"：global = base + rel，
 *    其中 base 是本会话 rel 0 对应的全局序号。换会话时 base 取 high+1，
 *    high 永不回退，因此旧会话迟到的 CAS 无法污染新会话的高水位。
 *
 * 前后判断（模差）：
 *  - 相对当前最高进度 highRel = high - base，取 low32 = highRel mod 2^32；
 *    delta = (seq32 - low32) mod 2^32。
 *  - delta == 2^31（恰好半圈）→ ambiguous，不猜方向、不改变任何状态。
 *  - 0 < delta < 2^31 → 合法向前进度，候选 rel = highRel + delta。
 *  - delta > 2^31 → 向后 back = 2^32 - delta，候选 rel = highRel - back；
 *    候选 < 0 或 <= highRel - W（窗口宽度 W < 2^31）→ too-old，窗外旧值不再放行。
 *  - 保留窗 (highRel - W, highRel] 内同一扩展序号最多 accept 一次。
 *
 * 槽位与 O(1) 失效：
 *  - 槽数 == 窗口宽度 W，槽下标 = global mod W；存储量严格由 W 约束。
 *  - 每槽 16 字节：word0(u64) 存放打包序号 (global<<1)|1（奇数），
 *    特殊值 EMPTY/BUSY 为偶数；tag(i32) 存放所属会话 id。
 *  - 巨大前跳或会话换代都不逐槽清理：旧条目靠 tag 不匹配或序号超出窗口
 *    被惰性识别为 stale，下次用到该槽时经 BUSY 独占回收，O(1)。
 *
 * 并发协议（可线性化）：
 *  - 头部 (sessionId, base, high) 用变更序号锁读出一致快照。
 *  - 向前候选先推进 high（CAS 循环，推进前核对会话未变），再认领槽位。
 *  - 认领：同会话槽单 CAS；跨会话/过期槽先 CAS 置 BUSY 独占，再写 tag 与序号。
 *  - accept 的线性化点是槽位 CAS/回收成功、且事后核对会话 id 未变的那一刻；
 *    核对失败 → session-invalid（槽内留下的是旧会话标记，新会话会将其回收，无污染）。
 *  - 暂停在更新中途的 Worker 恢复后重新读取当前状态继续协议，
 *    每个 (sessionId, extSeq) 至多产生一个 accept。
 *
 * 已知限制：Worker 若在持有 BUSY 的数条指令窗口内被强行 terminate，
 * 该槽类会自旋等待（SharedArrayBuffer 无 128 位 CAS，无法完全避免）；
 * 测试中的"更新中途崩溃"打在安全点（高水位已推进、槽位未认领）上。
 */

export const Decision = {
  Accept: 'accept',
  Duplicate: 'duplicate',
  TooOld: 'too-old',
  SessionInvalid: 'session-invalid',
  Ambiguous: 'ambiguous',
  NeedNewSession: 'need-new-session',
} as const;

export type Decision = (typeof Decision)[keyof typeof Decision];

export interface RegisterResult {
  decision: Decision;
  /** 做出决定时使用的会话 id（回显调用方传入值） */
  sessionId: number;
  /** 候选的会话内扩展序号（存在候选时返回，供调用方核对唯一接纳记录） */
  extSeq?: bigint;
}

/** 测试注入钩子：在协议的关键中间点暂停，用于构造确定性交错/崩溃场景。 */
export interface DedupHooks {
  /** 高水位已推进、槽位尚未认领（崩溃安全点） */
  afterAdvanceHigh?: () => void;
  /** 回收槽位时已置 BUSY、尚未写回（持有槽位独占） */
  midRecycle?: () => void;
  /** 槽位已认领、尚未做会话有效性核对 */
  beforeAcceptValidate?: () => void;
}

const MAGIC = 0x53444550; // 'SDEP'
const LAYOUT_VERSION = 1;

// ---- 头部布局（64 字节）----
// 字节 0:  magic i32
// 字节 4:  layout version i32
// 字节 8:  base u64   —— 本会话 rel 0 对应的全局序号
// 字节 16: high i64   —— 全局高水位（跨会话单调不减）
// 字节 24: change i32 —— 会话变更序号锁（奇数 = 变更进行中）
// 字节 28: session i32—— 当前会话 id（从 1 起单调递增）
// 字节 32: width i32  —— 窗口宽度 W
// 字节 36..63: 保留
const I32_MAGIC = 0;
const I32_LAYOUT = 1;
const I32_CHANGE = 6;
const I32_SESSION = 7;
const I32_WIDTH = 8;

const Q_BASE = 1; // u64 下标（字节 8）
const Q_HIGH = 2; // i64 下标（字节 16）

const HEADER_BYTES = 64;
const SLOT_BYTES = 16;

// word0 特殊值（均为偶数；合法打包序号 (g<<1)|1 均为奇数，且 g <= 2^63-2 时 <= 2^64-3）
const EMPTY = 0xffffffffffffffffn;
const BUSY = 0xfffffffffffffffen;

/** 非负有符号 64 位界限 2^63 - 1；候选达到它之前要求换会话 */
const MAX_EXT = 0x7fffffffffffffffn;

const HALF_SPACE = 0x80000000; // 2^31，半个序号空间
const SEQ_SPACE = 0x100000000; // 2^32

/** 槽 s 的 word0 在 BigUint64Array 中的下标（字节 64 + 16s） */
function slotWord0(slot: number): number {
  return 8 + slot * 2;
}

/** 槽 s 的 tag 在 Int32Array 中的下标（字节 64 + 16s + 8） */
function slotTag(slot: number): number {
  return 18 + slot * 4;
}

/** 窗口宽度为 W 时所需的 SharedArrayBuffer 字节数（存储量由 W 约束） */
export function requiredByteLength(windowWidth: number): number {
  return HEADER_BYTES + windowWidth * SLOT_BYTES;
}

export class SharedDedup {
  readonly sab: SharedArrayBuffer;
  readonly windowWidth: number;
  private readonly i32: Int32Array;
  private readonly u64: BigUint64Array;
  private readonly i64: BigInt64Array;
  private hooks: DedupHooks | null = null;

  private constructor(sab: SharedArrayBuffer) {
    this.sab = sab;
    this.i32 = new Int32Array(sab);
    this.u64 = new BigUint64Array(sab);
    this.i64 = new BigInt64Array(sab);
    if (Atomics.load(this.i32, I32_MAGIC) !== MAGIC) {
      throw new Error('buffer is not an initialized SharedDedup');
    }
    if (Atomics.load(this.i32, I32_LAYOUT) !== LAYOUT_VERSION) {
      throw new Error('unsupported SharedDedup layout version');
    }
    this.windowWidth = Atomics.load(this.i32, I32_WIDTH);
    if (sab.byteLength < requiredByteLength(this.windowWidth)) {
      throw new Error('buffer smaller than the layout requires');
    }
  }

  /**
   * 在主线程创建并初始化一块共享去重窗。
   * 窗口宽度必须满足 1 <= W < 2^31（小于半个序号空间）。
   */
  static create(windowWidth: number, sab?: SharedArrayBuffer): SharedDedup {
    if (!Number.isInteger(windowWidth) || windowWidth < 1 || windowWidth >= HALF_SPACE) {
      throw new RangeError('window width must be an integer in [1, 2^31)');
    }
    const needed = requiredByteLength(windowWidth);
    const buf = sab ?? new SharedArrayBuffer(needed);
    if (buf.byteLength < needed) {
      throw new RangeError('provided SharedArrayBuffer is too small');
    }
    const i32 = new Int32Array(buf);
    const u64 = new BigUint64Array(buf);
    const i64 = new BigInt64Array(buf);
    Atomics.store(i32, I32_LAYOUT, LAYOUT_VERSION);
    Atomics.store(i32, I32_CHANGE, 0);
    Atomics.store(i32, I32_SESSION, 1); // 首个会话 id = 1
    Atomics.store(i32, I32_WIDTH, windowWidth);
    Atomics.store(u64, Q_BASE, 0n);
    Atomics.store(i64, Q_HIGH, -1n); // 空会话：最高进度为 rel -1，首个合法序号为 0
    for (let s = 0; s < windowWidth; s++) {
      Atomics.store(u64, slotWord0(s), EMPTY);
      Atomics.store(i32, slotTag(s), 0); // tag 0 = 不属于任何会话
    }
    Atomics.store(i32, I32_MAGIC, MAGIC); // 最后落 magic，attach 据此判定初始化完成
    return new SharedDedup(buf);
  }

  /** 在 Worker 中附加到已有共享缓冲。 */
  static attach(sab: SharedArrayBuffer): SharedDedup {
    return new SharedDedup(sab);
  }

  /** 当前会话 id（每次调用实时读取共享内存）。 */
  get sessionId(): number {
    return Atomics.load(this.i32, I32_SESSION);
  }

  /** 测试专用：注入协议中间点钩子。 */
  setHooks(hooks: DedupHooks | null): void {
    this.hooks = hooks;
  }

  /**
   * 会话换代：清空逻辑去重事实（槽位惰性失效，不逐槽清理），
   * 旧会话 id 的后续调用一律得到 session-invalid。返回新会话 id。
   */
  startNewSession(): number {
    const i32 = this.i32;
    // 进入变更临界区（序号锁置奇）
    for (;;) {
      const c = Atomics.load(i32, I32_CHANGE);
      if (c & 1) continue;
      if (Atomics.compareExchange(i32, I32_CHANGE, c, c + 1) === c) break;
    }
    const newSid = (Atomics.load(i32, I32_SESSION) + 1) | 0;
    // 全局高水位 +1 作为新会话基址：单调不回退，旧会话迟到的 CAS 无法命中新值
    const base = Atomics.add(this.i64, Q_HIGH, 1n) + 1n;
    Atomics.store(this.u64, Q_BASE, base);
    Atomics.store(i32, I32_SESSION, newSid);
    Atomics.store(i32, I32_CHANGE, Atomics.load(i32, I32_CHANGE) + 1); // 置偶，释放
    return newSid;
  }

  /**
   * 登记一条 32 位序号消息，返回首次接纳决定。
   * 所有并发调用都可以解释成某个遵守实际先后的串行顺序（可线性化）。
   */
  register(sessionId: number, seq32: number): RegisterResult {
    seq32 = seq32 >>> 0;

    // 一致快照 (sessionId, base, high)：变更序号锁保护
    let sid: number;
    let base: bigint;
    let high: bigint;
    for (;;) {
      const c1 = Atomics.load(this.i32, I32_CHANGE);
      if (c1 & 1) continue;
      sid = Atomics.load(this.i32, I32_SESSION);
      base = Atomics.load(this.u64, Q_BASE);
      high = Atomics.load(this.i64, Q_HIGH);
      const c2 = Atomics.load(this.i32, I32_CHANGE);
      if (c1 === c2) break;
    }

    if (sid !== sessionId) {
      // 迟到旧会话调用无权操作新会话
      return { decision: Decision.SessionInvalid, sessionId };
    }

    const hRel = high - base; // 当前最高进度（会话内扩展序号，空会话为 -1）
    const low = Number(hRel & 0xffffffffn); // BigInt 按位与即二进制补码语义，负值也正确
    const delta = (seq32 - low) >>> 0; // 模 2^32 差

    if (delta === HALF_SPACE) {
      // 恰好半圈：不猜方向，不改变状态
      return { decision: Decision.Ambiguous, sessionId };
    }

    const width = BigInt(this.windowWidth);
    let cRel: bigint;
    let forward = false;
    if (delta < HALF_SPACE) {
      // 合法向前进度（含 delta == 0，即重报当前最高进度）
      cRel = hRel + BigInt(delta);
      forward = delta !== 0;
    } else {
      const back = BigInt(SEQ_SPACE - delta);
      cRel = hRel - back;
      if (cRel < 0n) return { decision: Decision.TooOld, sessionId, extSeq: cRel };
      if (cRel <= hRel - width) return { decision: Decision.TooOld, sessionId, extSeq: cRel };
    }
    if (cRel < 0n) {
      // delta == 0 且会话尚为空（hRel == -1）：序号在会话起点之前
      return { decision: Decision.TooOld, sessionId, extSeq: cRel };
    }

    const gc = base + cRel; // 全局序号
    if (gc >= MAX_EXT) {
      // 达到非负有符号 64 位界限前要求换会话
      return { decision: Decision.NeedNewSession, sessionId, extSeq: cRel };
    }

    if (forward) {
      // 先推进高水位（推进失败说明会话已换代）
      if (!this.advanceHigh(gc, sid)) {
        return { decision: Decision.SessionInvalid, sessionId };
      }
      this.hooks?.afterAdvanceHigh?.(); // 崩溃安全点：此刻被打断不会留下半成品槽位
    }

    return this.claim(gc, cRel, sid);
  }

  /**
   * 把全局高水位推进到 gc（只增不减）。
   * 每次 CAS 前核对会话未变更；返回 false 表示会话已换代。
   */
  private advanceHigh(gc: bigint, sid: number): boolean {
    for (;;) {
      const h = Atomics.load(this.i64, Q_HIGH);
      if (h >= gc) return true;
      if (Atomics.load(this.i32, I32_CHANGE) & 1) return false;
      if (Atomics.load(this.i32, I32_SESSION) !== sid) return false;
      // 若 startNewSession 的 +1 落在我们 load 与 CAS 之间，CAS 必失败并重试，
      // 重试时上面的会话核对会发现换代，因此旧会话无法抬高新会话的高水位。
      Atomics.compareExchange(this.i64, Q_HIGH, h, gc);
    }
  }

  /** 认领候选序号对应的槽位；返回 accept / duplicate / too-old / session-invalid。 */
  private claim(gc: bigint, cRel: bigint, sid: number): RegisterResult {
    const slot = Number(gc % BigInt(this.windowWidth));
    const w0 = slotWord0(slot);
    const tg = slotTag(slot);
    const packed = (gc << 1n) | 1n;

    for (;;) {
      const tag = Atomics.load(this.i32, tg);
      const v = Atomics.load(this.u64, w0);

      if (tag === sid) {
        if (v === packed) {
          // 保留窗内同一序号已被接纳过
          return this.validateRead(sid, cRel, Decision.Duplicate);
        }
        if (v === BUSY) continue; // 他人正在回收该槽，稍后重读
        if (v !== EMPTY && v >> 1n > gc) {
          // 槽内是本会话更新的序号：gc 已永久落在窗口之外
          return this.validateRead(sid, cRel, Decision.TooOld);
        }
        // 槽内是空或更旧的条目（同槽序号相差至少 W，旧条目必然已在窗外）：单 CAS 认领
        if (Atomics.compareExchange(this.u64, w0, v, packed) === v) {
          return this.validateAccept(sid, cRel);
        }
        continue; // CAS 失败：重读当前状态再决定
      }

      // 槽属于旧会话（或从未使用）：回收。先 CAS 置 BUSY 取得独占，
      // 保证同一时刻只有一个回收者；暂停后恢复的 Worker 会在重读循环里重新核对。
      if (v === BUSY) continue;
      if (Atomics.compareExchange(this.u64, w0, v, BUSY) !== v) continue;
      this.hooks?.midRecycle?.();
      Atomics.store(this.i32, tg, sid);
      Atomics.store(this.u64, w0, packed);
      return this.validateAccept(sid, cRel);
    }
  }

  /**
   * 读路径（duplicate / too-old）的会话核对：
   * 槽内条目可能是在会话换代之后由迟到的旧会话认领写下的（其 accept 已被判失效），
   * 只有确认会话未换代，读到的条目才确实属于"当前会话已接纳"的事实，
   * 此时决定可以线性化到读槽的那一刻；否则本次调用应判 session-invalid。
   */
  private validateRead(sid: number, cRel: bigint, decision: Decision): RegisterResult {
    const cur = Atomics.load(this.i32, I32_SESSION);
    if (cur !== sid) {
      return { decision: Decision.SessionInvalid, sessionId: sid, extSeq: cRel };
    }
    return { decision, sessionId: sid, extSeq: cRel };
  }

  /**
   * accept 的最终核对：认领槽位之后、返回之前确认会话没有换代。
   * 若期间换了会话，本次认领留在旧会话的标记里（对新会话不可见），返回 session-invalid。
   */
  private validateAccept(sid: number, cRel: bigint): RegisterResult {
    this.hooks?.beforeAcceptValidate?.();
    const cur = Atomics.load(this.i32, I32_SESSION);
    if (cur !== sid) {
      return { decision: Decision.SessionInvalid, sessionId: sid, extSeq: cRel };
    }
    return { decision: Decision.Accept, sessionId: sid, extSeq: cRel };
  }

  // ---- 测试专用辅助（要求在静默期调用）----

  /** 测试专用：直接把高水位设为会话内扩展序号 rel（用于合成回绕/界限场景）。 */
  __testSetHighRel(rel: bigint): void {
    const base = Atomics.load(this.u64, Q_BASE);
    Atomics.store(this.i64, Q_HIGH, base + rel);
  }

  /** 测试专用：读取头部当前状态。 */
  __testState(): { sessionId: number; base: bigint; high: bigint; highRel: bigint } {
    const sessionId = Atomics.load(this.i32, I32_SESSION);
    const base = Atomics.load(this.u64, Q_BASE);
    const high = Atomics.load(this.i64, Q_HIGH);
    return { sessionId, base, high, highRel: high - base };
  }
}
