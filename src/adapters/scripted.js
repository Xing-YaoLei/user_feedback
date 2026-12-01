/**
 * 脚本化推送适配器：测试、离线演练与演示用的可控边界。
 *
 * 真实接入时只需实现同样的接口：
 * ```js
 * const adapter = {
 *   // 下发一批实例，解析为“本批当前已知的回执”（可以只确认部分实例恢复，
 *   // 也可以包含更早批次迟到的回执）。
 *   async pushBatch(batch, context) {
 *     const resp = await fetch('/config/push', { method: 'POST', body: JSON.stringify({ batch }) });
 *     return resp.receipts; // [{ instanceId, ok: true } | { instanceId, ok: false, error }]
 *   }
 * };
 * ```
 *
 * ScriptedAdapter 的 script 支持三种形式：
 * 1. 回执数组：第 N 次调用使用 script[min(N, length-1)]，每项可以是回执数组，
 *    也可以是 (batch, ctx, callIndex) => receipts 的函数；
 * 2. 单个函数：(batch, ctx, callIndex) => receipts；
 * 3. 以上每一步都可以返回 Promise（适配器允许异步）。
 *
 * 所有调用记录在 adapter.calls，便于断言批次序列与上下文。
 */

export class ScriptedAdapter {
  /**
   * @param {ReceiptScript} [script]
   */
  constructor(script = []) {
    this.script = script;
    /** @type {Array<{batch:string[], ctx:PushContext}>} */
    this.calls = [];
  }

  /**
   * @param {string[]} batch
   * @param {PushContext} ctx
   * @returns {Promise<import('../state.js').Receipt[]>}
   */
  async pushBatch(batch, ctx) {
    const callIndex = this.calls.length;
    this.calls.push({ batch: [...batch], ctx });

    /** @type {unknown} */
    let step;
    if (typeof this.script === 'function') {
      step = this.script(batch, ctx, callIndex);
    } else if (Array.isArray(this.script)) {
      const entry = this.script[Math.min(callIndex, this.script.length - 1)];
      step = typeof entry === 'function' ? entry(batch, ctx, callIndex) : entry;
    } else {
      throw new Error('ScriptedAdapter 的 script 必须是数组或函数');
    }

    const receipts = await step;
    if (!Array.isArray(receipts)) {
      throw new Error(`ScriptedAdapter 第 ${callIndex + 1} 步必须返回回执数组，实际为 ${typeof receipts}`);
    }
    return receipts;
  }
}

/**
 * @typedef {Object} PushContext
 * @property {number} round 当前轮次（从 0 开始）
 * @property {import('../state.js').RolloutState} state 标记本批进入更新后的状态
 * @property {{now:()=>number}} clock 注入的时钟
 * @property {import('../spec.js').NormalizedSpec} spec 归一化规格
 */
/**
 * @typedef {import('../state.js').Receipt[] | ((batch:string[], ctx:PushContext, callIndex:number) => import('../state.js').Receipt[] | Promise<import('../state.js').Receipt[]>)} ReceiptStep
 */
/**
 * @typedef {ReceiptStep[] | ReceiptStep} ReceiptScript
 */
