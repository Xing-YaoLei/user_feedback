import { test } from "node:test";
import assert from "node:assert/strict";
import { DoubleGateBarrier } from "../src/index.ts";
import type {
  BarrierCallbacks,
  Credential,
  RosterEntry,
} from "../src/index.ts";
import {
  BrokenRoundError,
  InvalidRoundStateError,
  InvalidRosterChangeError,
  SessionMismatchError,
  StaleCredentialError,
  UnknownParticipantError,
} from "../src/index.ts";

/* ------------------------------------------------------------------ */
/* 测试辅助                                                             */
/* ------------------------------------------------------------------ */

function roster(...pairs: Array<[string, string]>): RosterEntry[] {
  return pairs.map(([participantId, sessionId]) => ({ participantId, sessionId }));
}

interface Harness {
  barrier: DoubleGateBarrier;
  events: string[];
  creds: Map<string, Credential>;
}

/** 构造带事件记录的屏障；事件名形如 "start:1"、"open:1"、"complete:1"。 */
function makeHarness(entries: RosterEntry[]): Harness {
  const h: Harness = {
    barrier: undefined as unknown as DoubleGateBarrier,
    events: [],
    creds: new Map(),
  };
  const callbacks: BarrierCallbacks = {
    onRoundStart: (info) => h.events.push(`start:${info.roundId}`),
    onEntryGateOpen: (info, credentials) => {
      h.events.push(`open:${info.roundId}`);
      for (const c of credentials) h.creds.set(`${c.roundId}:${c.participantId}`, c);
    },
    onRoundBroken: (info) => h.events.push(`broken:${info.roundId}`),
    onRoundComplete: (info) => h.events.push(`complete:${info.roundId}`),
  };
  h.barrier = new DoubleGateBarrier(entries, callbacks);
  return h;
}

const tick = (): Promise<void> => new Promise((r) => queueMicrotask(r));

/** 既兼容 Promise 拒绝，也兼容同步抛出。 */
async function rejects(
  p: Promise<unknown> | (() => Promise<unknown>),
  type: Function,
): Promise<void> {
  const promise = typeof p === "function" ? p() : p;
  await assert.rejects(promise, (err: unknown) => err instanceof type);
}

function throws(fn: () => unknown, type: Function): void {
  assert.throws(fn, (err: unknown) => err instanceof type);
}

/* ------------------------------------------------------------------ */
/* 1. 正常完整轮次：全员到达 -> 进入门开放 -> 全员离开 -> 退出门关闭      */
/* ------------------------------------------------------------------ */

test("正常轮次：全员到达才开进入门，全员离开才关退出门并自动开启下一轮", async () => {
  const h = makeHarness(roster(["a", "s1"], ["b", "s2"]));
  const b = h.barrier;

  assert.equal(b.currentRound().roundId, 1);
  assert.equal(b.currentRound().state, "gathering");

  // 注意：到达承诺要等进入门开放才兑现，必须先发起全部到达再等待，否则自死锁。
  const p1 = b.arrive("a", "s1");
  await tick();
  assert.equal(b.currentRound().state, "gathering", "未全员到达，进入门保持关闭");
  const p2 = b.arrive("b", "s2"); // 全员到达，进入门同步开放
  const [o1, o2] = await Promise.all([p1, p2]);
  assert.ok(o1.credential, "凭证在进入门开放时兑现");
  assert.equal(o1.credential?.roundId, 1);
  assert.equal(o1.duplicate, false);
  assert.equal(b.currentRound().state, "open", "全员到达，进入门开放");
  assert.ok(o2.credential);
  assert.deepEqual(h.events, ["start:1", "open:1"]);

  const c1 = h.creds.get("1:a")!;
  const c2 = h.creds.get("1:b")!;

  const d1 = await b.depart(c1);
  assert.deepEqual(d1, { roundId: 1, participantId: "a", accepted: true, duplicate: false });
  assert.equal(b.currentRound().state, "open", "还有人未离开，退出门不得关闭");

  // 重复离开重放原结果并标记 duplicate，计数不变。
  const d1Again = await b.depart({ ...c1 });
  assert.deepEqual(d1Again, { roundId: 1, participantId: "a", accepted: true, duplicate: true });

  await b.depart(c2);
  assert.equal(b.roundInfo(1).state, "completed");
  assert.equal(b.currentRound().roundId, 2, "退出门关闭后自动开启下一轮");
  assert.deepEqual(h.events, ["start:1", "open:1", "complete:1", "start:2"]);
});

/* ------------------------------------------------------------------ */
/* 2. 同轮同会话重复到达 / 离开共享原结果，不重复计数                      */
/* ------------------------------------------------------------------ */

test("重复到达与重复离开共享原终态结果，绝不重复计数", async () => {
  const h = makeHarness(roster(["a", "s1"], ["b", "s2"]));
  const b = h.barrier;

  const first = b.arrive("a", "s1");
  const second = b.arrive("a", "s1");
  assert.equal(first, second, "结算前的重复到达返回同一个 Promise（同一终态结果）");
  const pb = b.arrive("b", "s2"); // 全员到达，进入门开放
  await Promise.all([second, pb]);

  const c1 = h.creds.get("1:a")!;
  // 离开在进入门开放后立即结算：首次成功，重复离开重放为 duplicate 且不重复计数。
  const r1 = await b.depart(c1);
  const r2 = await b.depart({ ...c1 });
  assert.equal(r1.accepted, true);
  assert.equal(r1.duplicate, false);
  assert.equal(r2.accepted, true);
  assert.equal(r2.duplicate, true, "重复离开标记 duplicate");
  assert.equal(b.roundInfo(1).departed.length, 1, "只计一次离开");

  await b.depart(h.creds.get("1:b")!);
  assert.equal(b.currentRound().roundId, 2);
  // 后继轮中同参与者仍需重新到达，旧轮不影响计数。
  assert.deepEqual(b.currentRound().arrived, []);
});

/* ------------------------------------------------------------------ */
/* 3. 加入 / 正常退出申请只影响后继轮，当前轮名册冻结                     */
/* ------------------------------------------------------------------ */

test("名册调整只影响后继轮；每轮冻结参与者与会话代次", async () => {
  const h = makeHarness(roster(["a", "s1"], ["b", "s2"]));
  const b = h.barrier;

  b.requestJoin("c", "s3");
  b.requestLeave("a");
  assert.deepEqual(
    b.currentRound().participants.map((p) => p.participantId).sort(),
    ["a", "b"],
    "当前轮名册保持冻结",
  );

  // 调整仍处于待应用状态时的冲突 / 非法申请被拒绝。
  throws(() => b.requestJoin("", "s9"), InvalidRosterChangeError);
  throws(() => b.requestJoin("d", ""), InvalidRosterChangeError);
  throws(() => b.requestLeave("nobody"), InvalidRosterChangeError);
  // a 已在 pendingLeaves 中，不能同时申请加入。
  throws(() => b.requestJoin("a", "s9"), InvalidRosterChangeError);
  // 对仅在待加入名单的 c 申请退出 = 撤回加入，属合法操作。
  b.requestLeave("c");
  throws(() => b.requestLeave("c"), InvalidRosterChangeError, "撤回后 c 已无任何申请");
  b.requestJoin("c", "s3"); // 重新申请，保证后继轮名册仍含 c

  await Promise.all([b.arrive("a", "s1"), b.arrive("b", "s2")]);
  await rejects(() => b.arrive("c", "s3"), UnknownParticipantError);
  await b.depart(h.creds.get("1:a")!);
  await b.depart(h.creds.get("1:b")!);

  const r2 = b.currentRound();
  assert.equal(r2.roundId, 2);
  assert.deepEqual(
    r2.participants.map((p) => p.participantId).sort(),
    ["b", "c"],
    "后继轮应用加入与退出",
  );
  // 会话代次一并冻结。
  assert.equal(r2.participants.find((p) => p.participantId === "c")?.sessionId, "s3");

  await rejects(() => b.arrive("a", "s1"), UnknownParticipantError);
  await rejects(() => b.arrive("b", "wrong-session"), SessionMismatchError);

  // 后继轮开启后 pending 已清空：a 不在名册，其加入申请属于全新合法申请。
  b.requestJoin("a", "s1-new");
  // 对仅在待加入名单的 a 申请退出 = 撤回加入，静默成功；撤回后再次申请退出才报错。
  b.requestLeave("a");
  throws(() => b.requestLeave("a"), InvalidRosterChangeError, "a 既不在名册也无待加入申请");
});

/* ------------------------------------------------------------------ */
/* 4. 进入门开放前会话失效 / 取消：当前轮破坏，全部等待结束               */
/* ------------------------------------------------------------------ */

test("开放前会话失效破坏当前轮，所有到达等待以 BrokenRoundError 结束", async () => {
  const h = makeHarness(roster(["a", "s1"], ["b", "s2"]));
  const b = h.barrier;

  // b 尚未到达：进入门仍处于关闭（gathering）状态。
  const pA = b.arrive("a", "s1");
  const gate = b.completion();
  pA.catch(() => {});
  gate.catch(() => {});

  b.invalidateSession("b", "s2");

  await rejects(pA, BrokenRoundError);
  await rejects(gate, BrokenRoundError);
  assert.equal(b.currentRound().state, "broken");
  assert.equal(b.currentRound().breakReason?.kind, "session-invalidated");
  assert.deepEqual(h.events, ["start:1", "broken:1"]);

  // 已终结的到达重试返回各自原结果（同一个拒绝 Promise）。
  assert.equal(b.arrive("a", "s1", 1), pA);
});

test("开放前参与者取消破坏当前轮；重置后正常轮可重新通过", async () => {
  const h = makeHarness(roster(["a", "s1"], ["b", "s2"]));
  const b = h.barrier;

  const pA = b.arrive("a", "s1");
  pA.catch(() => {});
  b.cancel("b");
  await tick();
  assert.equal(b.currentRound().state, "broken");
  assert.equal(b.currentRound().breakReason?.kind, "cancelled");

  const info = b.reset();
  assert.equal(info.roundId, 2);
  assert.equal(info.state, "gathering");
  assert.deepEqual(h.events, ["start:1", "broken:1", "start:2"]);

  // 重置后正常轮完整通过。
  const pa = b.arrive("a", "s1");
  const pb = b.arrive("b", "s2");
  const [oa, ob] = await Promise.all([pa, pb]);
  assert.equal(b.currentRound().state, "open");
  await b.depart(oa.credential!);
  await b.depart(ob.credential!);
  assert.equal(b.currentRound().roundId, 3);
});

test("失效会话在开放前破坏当前轮；刷新会话代次并重置后恢复", async () => {
  const h = makeHarness(roster(["a", "s1"]));
  const b = h.barrier;
  // 名册内会话失效：即使尚无等待者，进入门开放前也按规约破坏当前轮。
  b.invalidateSession("a", "s1");
  assert.equal(b.currentRound().state, "broken");

  // 破坏轮上的新到达被明确拒绝。
  await rejects(() => b.arrive("a", "s1"), BrokenRoundError);

  // 刷新会话代次并显式重置后恢复。
  b.requestJoin("a", "s1-new");
  const info = b.reset();
  assert.equal(info.roundId, 2);
  assert.equal(
    info.participants.find((p) => p.participantId === "a")?.sessionId,
    "s1-new",
  );
  // 重置解除失效标记后，旧代次仍与冻结名册不匹配（名册已是新代次）。
  await rejects(() => b.arrive("a", "s1"), SessionMismatchError);
  const o = await b.arrive("a", "s1-new");
  assert.ok(o.credential);
});

/* ------------------------------------------------------------------ */
/* 5. 进入门开放后破坏：进入事实保留，退出等待破坏，不能自行开启下一轮     */
/* ------------------------------------------------------------------ */

test("开放后失效：保留进入事实，破坏退出等待，部分离开不能开启下一轮", async () => {
  const h = makeHarness(roster(["a", "s1"], ["b", "s2"], ["c", "s3"]));
  const b = h.barrier;

  const [oa, ob, oc] = await Promise.all([
    b.arrive("a", "s1"),
    b.arrive("b", "s2"),
    b.arrive("c", "s3"),
  ]);
  assert.equal(b.currentRound().state, "open");

  // 服务端的退出门同步点：在全员离开前保持挂起。
  const gate = b.completion();
  gate.catch(() => {});

  const rA = await b.depart(oa.credential!);
  assert.equal(rA.accepted, true);

  // b 的会话在退出阶段失效：破坏尚未完成的退出等待。
  b.invalidateSession("b", "s2");
  await rejects(gate, BrokenRoundError);

  const info = b.currentRound();
  assert.equal(info.state, "broken");
  assert.deepEqual(info.arrived.sort(), ["a", "b", "c"], "进入事实保留");
  assert.deepEqual(info.departed.sort(), ["a"], "已确认离开的事实保留");
  assert.equal(b.currentRound().roundId, 1, "破坏轮不得自行开启下一轮");

  // 已终结的离开重试重放原结果：a 成功（标记 duplicate）。
  const rAAgain = await b.depart(oa.credential!, 1);
  assert.equal(rAAgain.accepted, true);
  assert.equal(rAAgain.duplicate, true);
  // b、c 从未成功离开；破坏轮上其旧凭证的离开请求得到 BrokenRoundError。
  await rejects(() => b.depart(ob.credential!), BrokenRoundError);
  await rejects(() => b.depart(oc.credential!), BrokenRoundError);

  // 重置后的正常轮可以再次完整通过。
  b.reset();
  assert.equal(b.currentRound().roundId, 2);
  const [a2, b2, c2] = await Promise.all([
    b.arrive("a", "s1"),
    b.arrive("b", "s2"),
    b.arrive("c", "s3"),
  ]);
  await b.depart(a2.credential!);
  await b.depart(b2.credential!);
  assert.equal(b.currentRound().state, "open", "最后一人离开前退出门保持未关闭");
  await b.depart(c2.credential!);
  assert.equal(b.currentRound().roundId, 3);
  assert.equal(b.roundInfo(2).state, "completed");
});

/* ------------------------------------------------------------------ */
/* 6. 题目指定场景：最后一次到达通知内申请下一轮，随后破坏退出并重置，     */
/*    任何服务都不应越过尚未关闭的退出门；重置后正常轮再次完整通过         */
/* ------------------------------------------------------------------ */

test("重入场景：onEntryGateOpen 内同步申请下一轮 -> 破坏退出 -> 重置 -> 新轮完整通过", async () => {
  const events: string[] = [];
  const barrier = new DoubleGateBarrier(roster(["a", "s1"], ["b", "s2"]), {
    onRoundStart: (i) => events.push(`start:${i.roundId}`),
    onEntryGateOpen: (i, creds) => {
      events.push(`open:${i.roundId}`);
      // 仅在第 1 轮最后一次到达的通知内，同步申请下一轮的名册变更：c 加入、b 退出。
      if (i.roundId === 1) {
        barrier.requestJoin("c", "s3");
        barrier.requestLeave("b");
      }
      // 凭证可在通知内同步取用。
      assert.equal(creds.length, i.roundId === 1 ? 2 : 2);
    },
    onRoundBroken: (i) => events.push(`broken:${i.roundId}`),
    onRoundComplete: (i) => events.push(`complete:${i.roundId}`),
  });

  const pa = barrier.arrive("a", "s1");
  const pb = barrier.arrive("b", "s2");
  const [, ob] = await Promise.all([pa, pb]);
  assert.equal(barrier.currentRound().state, "open");

  // 任何服务都在退出门同步点等待。
  const gate = barrier.completion();
  gate.catch(() => {});

  // 退出阶段被破坏（b 的会话失效）。
  barrier.invalidateSession("b", "s2");
  await rejects(gate, BrokenRoundError);
  assert.equal(barrier.currentRound().state, "broken");
  assert.equal(barrier.currentRound().roundId, 1, "退出门未关闭，没有服务越到下一轮");
  assert.deepEqual(events, ["start:1", "open:1", "broken:1"]);

  // 显式重置：通知内申请的名册调整在新轮生效。
  barrier.reset();
  const r2 = barrier.currentRound();
  assert.equal(r2.roundId, 2);
  assert.deepEqual(
    r2.participants.map((p) => p.participantId).sort(),
    ["a", "c"],
  );
  assert.deepEqual(events, ["start:1", "open:1", "broken:1", "start:2"]);

  // 旧轮凭证在新轮明确失效；迟到的旧轮操作不改变新轮。
  await rejects(() => barrier.depart(ob.credential!), StaleCredentialError);

  // 重置后的正常轮再次完整通过（新轮名册为 a、c）。
  const [qa, qc] = await Promise.all([
    barrier.arrive("a", "s1"),
    barrier.arrive("c", "s3"),
  ]);
  assert.equal(barrier.currentRound().state, "open");
  // 重复到达重放原结果并标记 duplicate，不重复计数。
  const qcAgain = await barrier.arrive("c", "s3");
  assert.equal(qcAgain.duplicate, true);
  await barrier.depart(qa.credential!);
  assert.equal(barrier.currentRound().state, "open");
  await barrier.depart(qc.credential!);
  assert.equal(barrier.currentRound().roundId, 3);
  assert.deepEqual(events, [
    "start:1",
    "open:1",
    "broken:1",
    "start:2",
    "open:2",
    "complete:2",
    "start:3",
  ]);
});

/* ------------------------------------------------------------------ */
/* 7. 过时凭证：伪造令牌、跨轮使用、迟到的定时器回调                       */
/* ------------------------------------------------------------------ */

test("伪造凭证与跨轮凭证显式失效", async () => {
  const h = makeHarness(roster(["a", "s1"]));
  const b = h.barrier;
  const o = await b.arrive("a", "s1");
  const cred = o.credential!;

  await rejects(() => b.depart({ ...cred, token: "forged" }), StaleCredentialError);
  await rejects(() => b.depart({ ...cred, participantId: "x" }), StaleCredentialError);
  await rejects(
    () => b.depart(null as unknown as Credential),
    StaleCredentialError,
  );

  // 正常完成轮 1。
  await b.depart(cred);
  assert.equal(b.currentRound().roundId, 2);
  // 旧凭证跨轮使用且该轮已有离开终态：重放原结果（不改变新轮），而非再次生效。
  const replay = await b.depart(cred);
  assert.equal(replay.roundId, 1);
  assert.equal(replay.duplicate, true);
  assert.equal(b.currentRound().roundId, 2, "重放不改变新轮");
  // 旧轮显式到达重试（a 在旧轮确有到达记录、会话一致）：重放原成功结果并标记 duplicate。
  const arriveReplay = await b.arrive("a", "s1", 1);
  assert.equal(arriveReplay.roundId, 1);
  assert.equal(arriveReplay.duplicate, true);
  assert.equal(b.currentRound().roundId, 2, "到达重放同样不改变新轮");
  // 旧轮中从不存在的参与者 / 不一致会话的迟到请求：显式过时拒绝。
  await rejects(() => b.arrive("ghost", "s9", 1), StaleCredentialError);
  await rejects(() => b.arrive("a", "wrong-session", 1), StaleCredentialError);
});

test("迟到的旧轮定时器回调不改变新轮状态", async () => {
  const h = makeHarness(roster(["a", "s1"], ["b", "s2"]));
  const b = h.barrier;

  const [oa] = await Promise.all([b.arrive("a", "s1"), b.arrive("b", "s2")]);
  const staleCred = oa.credential!;

  // 让轮 1 走完，模拟一个持有旧凭证的迟到定时器回调。
  await b.depart(h.creds.get("1:a")!);
  await b.depart(h.creds.get("1:b")!);
  assert.equal(b.currentRound().roundId, 2);

  await new Promise((resolve) => setTimeout(resolve, 10));
  // 伪造令牌的迟到回调：明确过时失效。
  await rejects(
    () => b.depart({ ...staleCred, token: "late-forged" }),
    StaleCredentialError,
  );
  // 真实旧凭证的迟到回调：只重放旧轮终态，不触碰新轮。
  const replay = await b.depart(staleCred);
  assert.equal(replay.roundId, 1);
  assert.equal(b.currentRound().roundId, 2, "新轮不受迟到回调影响");
  assert.equal(b.currentRound().state, "gathering");

  // 新轮依然可以完整通过。
  const [a2, b2] = await Promise.all([b.arrive("a", "s1"), b.arrive("b", "s2")]);
  await b.depart(a2.credential!);
  await b.depart(b2.credential!);
  assert.equal(b.currentRound().roundId, 3);
});

/* ------------------------------------------------------------------ */
/* 8. 快实例约束：退出门未关闭前不得开始下一轮                             */
/* ------------------------------------------------------------------ */

test("快实例不能越过未关闭的退出门开始下一轮", async () => {
  const h = makeHarness(roster(["a", "s1"], ["b", "s2"]));
  const b = h.barrier;

  await Promise.all([b.arrive("a", "s1"), b.arrive("b", "s2")]);
  const fast = h.creds.get("1:a")!;
  const slow = h.creds.get("1:b")!;

  // 快实例反复尝试离开与重放，轮次不得前进。
  await b.depart(fast);
  await b.depart({ ...fast });
  await b.depart(fast, 1);
  assert.equal(b.currentRound().roundId, 1);
  assert.equal(b.currentRound().state, "open");
  assert.equal(b.roundInfo(1).departed.length, 1);

  // 慢实例离开后才关退出门。
  await b.depart(slow);
  assert.equal(b.currentRound().roundId, 2);
});

/* ------------------------------------------------------------------ */
/* 9. 重置守卫与回调内同步重入的一致性                                    */
/* ------------------------------------------------------------------ */

test("健康轮次调用 reset 被拒绝；onRoundComplete 内同步重入状态一致", async () => {
  const h = makeHarness(roster(["a", "s1"]));
  const b = h.barrier;
  throws(() => b.reset(), InvalidRoundStateError);

  let observedAtComplete = -1;
  const b2 = new DoubleGateBarrier(
    roster(["x", "sx"]),
    {
      onRoundComplete: (info) => {
        observedAtComplete = info.roundId;
        // 回调触发时后继轮已一致地可见。
        assert.equal(b2.currentRound().roundId, info.roundId + 1);
        assert.equal(b2.currentRound().state, "gathering");
      },
    },
  );
  const o = await b2.arrive("x", "sx");
  await b2.depart(o.credential!);
  assert.equal(observedAtComplete, 1);
  assert.equal(b2.currentRound().roundId, 2);
});

test("破坏轮重置会保留待应用名册调整，并在新轮一次性生效", async () => {
  const h = makeHarness(roster(["a", "s1"], ["b", "s2"]));
  const b = h.barrier;

  b.requestJoin("c", "s3");
  b.arrive("a", "s1").catch(() => {});
  b.arrive("b", "s2").catch(() => {});
  b.cancel("a");
  await tick();

  const info = b.reset();
  assert.deepEqual(
    info.participants.map((p) => p.participantId).sort(),
    ["a", "b", "c"],
  );
});

test("completion 是轮次级同步点：完成后重放成功终态，破坏后重放拒绝终态", async () => {
  const h = makeHarness(roster(["a", "s1"], ["b", "s2"]));
  const b = h.barrier;

  const gate1 = b.completion();
  const [oa, ob] = await Promise.all([b.arrive("a", "s1"), b.arrive("b", "s2")]);
  await b.depart(oa.credential!);
  await b.depart(ob.credential!);
  const done = await gate1;
  assert.equal(done.roundId, 1);
  assert.equal(done.nextRoundId, 2);
  // 完成后再次等待同一轮：重放成功终态。
  const replay = await b.completion(1);
  assert.equal(replay.roundId, 1);

  // 新一轮破坏后，对新轮的 completion 重放拒绝终态。
  const gate2 = b.completion(2);
  gate2.catch(() => {});
  b.arrive("a", "s1").catch(() => {});
  b.arrive("b", "s2").catch(() => {});
  b.cancel("a");
  await rejects(gate2, BrokenRoundError);
  await rejects(() => b.completion(2), BrokenRoundError);
});

/* ------------------------------------------------------------------ */
/* 10. 交错与崩溃：门开放通知内同步破坏、连续多轮交错                      */
/* ------------------------------------------------------------------ */

test("进入门开放通知内同步破坏：进入事实保留、退出等待立即被破坏", async () => {
  let openedRound = -1;
  const refs: { barrier?: DoubleGateBarrier } = {};
  const barrier = new DoubleGateBarrier(
    [
      { participantId: "a", sessionId: "s1" },
      { participantId: "b", sessionId: "s2" },
    ],
    {
      onEntryGateOpen: (info) => {
        openedRound = info.roundId;
        // 通知内同步发起后继操作：刚开放立即破坏退出阶段。
        refs.barrier!.invalidateSession("b", "s2");
      },
    },
  );
  refs.barrier = barrier;

  const gate = barrier.completion();
  gate.catch(() => {});
  const [oa, ob] = await Promise.all([
    barrier.arrive("a", "s1"),
    barrier.arrive("b", "s2"),
  ]);
  assert.equal(openedRound, 1);
  // 凭证已签发（进入事实保留），但轮已破坏。
  assert.ok(oa.credential && ob.credential);
  assert.equal(barrier.currentRound().state, "broken");
  assert.deepEqual(barrier.currentRound().arrived.sort(), ["a", "b"]);
  await rejects(gate, BrokenRoundError);
  // 退出门未关闭，轮次未前进。
  assert.equal(barrier.currentRound().roundId, 1);
});

test("连续多轮交错：名册逐轮变化，每轮独立冻结、互不串账", async () => {
  const h = makeHarness(roster(["a", "s1"], ["b", "s2"]));
  const b = h.barrier;

  // 第 1 轮：a、b。
  let [oa, ob] = await Promise.all([b.arrive("a", "s1"), b.arrive("b", "s2")]);
  b.requestJoin("c", "s3"); // 第 2 轮加入 c
  await b.depart(oa.credential!);
  await b.depart(ob.credential!);
  assert.equal(b.currentRound().roundId, 2);
  assert.deepEqual(
    b.currentRound().participants.map((p) => p.participantId).sort(),
    ["a", "b", "c"],
  );

  // 第 2 轮：a、b、c，交错到达（先两个，再补最后一个）。
  const pa = b.arrive("a", "s1");
  const pc = b.arrive("c", "s3");
  await tick();
  assert.equal(b.currentRound().state, "gathering");
  [, , ob] = [null, null, await b.arrive("b", "s2")];
  const ra = await pa;
  const rc = await pc;
  assert.equal(b.currentRound().state, "open");
  b.requestLeave("a"); // 第 3 轮 a 退出
  await b.depart(ra.credential!);
  await b.depart(ob.credential!);
  await b.depart(rc.credential!);

  assert.equal(b.currentRound().roundId, 3);
  assert.deepEqual(
    b.currentRound().participants.map((p) => p.participantId).sort(),
    ["b", "c"],
  );
  // 历史轮账本独立可查、互不串账。
  assert.equal(b.roundInfo(1).state, "completed");
  assert.equal(b.roundInfo(2).state, "completed");
  assert.deepEqual(b.roundInfo(1).arrived.sort(), ["a", "b"]);
  assert.deepEqual(b.roundInfo(2).arrived.sort(), ["a", "b", "c"]);
});
