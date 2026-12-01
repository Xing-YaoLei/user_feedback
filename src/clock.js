/**
 * 时钟抽象。Broker 只用时钟给消息打“入队时间戳”，并据此计算最老积压消息的年龄，
 * 从而让测试可以用可控时钟确定性地识别“是哪条订阅拖住了积压”。
 */
export class Clock {
  /** @returns {number} 毫秒时间戳 */
  now() {
    throw new Error('Clock.now() 未实现');
  }
}

/** 委托给系统时间的真实时钟。 */
export class SystemClock extends Clock {
  now() {
    return Date.now();
  }
}

/**
 * 可控假时钟：时间只能通过 tick/set 手动推进，测试期间不受真实时间影响。
 */
export class FakeClock extends Clock {
  /** @param {number} [initial] 初始毫秒时间戳 */
  constructor(initial = 0) {
    super();
    this._now = initial;
  }

  now() {
    return this._now;
  }

  /** 直接设置当前时间。 */
  set(ms) {
    this._now = ms;
    return this._now;
  }

  /** 向前推进指定毫秒数。 */
  tick(ms = 1) {
    this._now += ms;
    return this._now;
  }
}
