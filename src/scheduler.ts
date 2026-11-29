import type { Scheduler } from "./types.ts";

/**
 * 默认调度器：截止时间基于 setImmediate 家族（这里用 setTimeout），
 * 队列泵送基于 queueMicrotask。
 */
export const defaultScheduler: Scheduler = {
  setTimeout(fn: () => void, ms: number) {
    return setTimeout(fn, ms);
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
  queueMicrotask(fn: () => void) {
    queueMicrotask(fn);
  },
};
