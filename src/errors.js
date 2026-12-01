/**
 * 容量不足错误。
 *
 * 该错误是“可重试”的：本次发布没有在 Broker 中留下任何残留（整体回滚），
 * 调用方在通过 ack/cleanup 等方式腾出空间后，可以用同一个 payload 重新 publish，
 * Broker 会依据重试时刻（而非首次尝试时刻）的订阅积压重新判断。
 */
export class CapacityExceededError extends Error {
  /**
   * @param {object} info
   * @param {'shared-quota'|'subscription-quota'} info.reason 被哪一级配额拒绝
   * @param {number} info.sequence 本次拟使用的发布序号（未提交，不会占用）
   * @param {number} info.bodyBytes 消息正文字节数
   * @param {object} info.snapshot 判断时刻的容量快照（用于排查与重试前核对）
   * @param {string} [info.subscriptionId] 触发单订阅上限的订阅 id
   */
  constructor({ reason, sequence, bodyBytes, snapshot, subscriptionId }) {
    const where =
      reason === 'shared-quota'
        ? `共享正文配额不足（正文 ${bodyBytes} 字节）`
        : `订阅 ${subscriptionId} 积压配额不足（正文 ${bodyBytes} 字节）`;
    super(where);
    this.name = 'CapacityExceededError';
    this.code = 'CAPACITY_EXCEEDED';
    /** 始终为 true：失败发布未写入任何状态，调用方可安全重试 */
    this.retryable = true;
    this.reason = reason;
    this.sequence = sequence;
    this.bodyBytes = bodyBytes;
    this.snapshot = snapshot;
    this.subscriptionId = subscriptionId;
  }
}
