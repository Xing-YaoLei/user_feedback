/**
 * 时钟抽象：生产环境用系统时钟，测试/演示用 ManualClock 精确控制时间戳。
 */

/** @returns {{ now: () => number }} */
export function createSystemClock() {
  return { now: () => Date.now() };
}

/**
 * 可控时钟。
 * @param {number} [start=0] 起始时间（毫秒）
 */
export function createManualClock(start = 0) {
  let current = start;
  return {
    now: () => current,
    /** 前进指定毫秒（默认 1ms），返回新时间。 */
    advance(ms = 1) {
      current += ms;
      return current;
    },
    /** 直接设置时间。 */
    setTime(value) {
      current = value;
      return current;
    },
  };
}
