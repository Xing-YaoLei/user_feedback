import { Decision, SharedDedup, type RegisterResult } from './dedup.ts';

/**
 * 调用方适配器：面向消息流的本地封装。
 *  - 自动跟踪当前会话 id；
 *  - 收到 need-new-session 时执行会话换代并用新会话重报该消息；
 *  - 收到 session-invalid 时（他处已换代）采纳当前会话并重报一次；
 *    若调用方需要严格区分"迟到旧会话消息"，可改用 SharedDedup.register 直接判定。
 */
export class DedupClient {
  private readonly dd: SharedDedup;
  private sid: number;

  constructor(dd: SharedDedup) {
    this.dd = dd;
    this.sid = dd.sessionId;
  }

  get sessionId(): number {
    return this.sid;
  }

  /** 提交一条 32 位序号消息，返回（可能经会话轮换后的）最终决定。 */
  submit(seq32: number): RegisterResult {
    let r = this.dd.register(this.sid, seq32);
    if (r.decision === Decision.NeedNewSession) {
      this.sid = this.dd.startNewSession();
      r = this.dd.register(this.sid, seq32);
    } else if (r.decision === Decision.SessionInvalid) {
      this.sid = this.dd.sessionId;
      r = this.dd.register(this.sid, seq32);
    }
    return r;
  }
}
