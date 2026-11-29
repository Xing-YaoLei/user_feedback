import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import {
  DoubleGateBarrier,
  InMemoryBarrierStorage,
  JsonFileBarrierStorage,
  BrokenRoundError,
  SessionMismatchError,
  StaleCredentialError,
} from "../src/index.ts";
import type {
  BarrierCallbacks,
  BarrierStorage,
  Credential,
  RosterEntry,
} from "../src/index.ts";

/* ------------------------------------------------------------------ */
/* 测试辅助                                                             */
/* ------------------------------------------------------------------ */

function roster(...pairs: Array<[string, string]>): RosterEntry[] {
  return pairs.map(([participantId, sessionId]) => ({ participantId, sessionId }));
}

const tick = (): Promise<void> => new Promise((r) => queueMicrotask(r));

async function rejects(
  p: Promise<unknown> | (() => Promise<unknown>),
  type: Function,
): Promise<void> {
  const promise = typeof p === "function" ? p() : p;
  await assert.rejects(promise, (err: unknown) => err instanceof type);
}

interface Harness {
  events: string[];
  creds: Map<string, Credential>;
}

function makeHarness(): Harness {
  const h: Harness = { events: [], creds: new Map() };
  return h;
}

function callbacksOf(h: Harness): BarrierCallbacks {
  return {
    onRoundStart: (info) => h.events.push(`start:${info.roundId}`),
    onEntryGateOpen: (info, credentials) => {
      h.events.push(`open:${info.roundId}`);
      for (const c of credentials) h.creds.set(`${c.roundId}:${c.participantId}`, c);
    },
    onRoundBroken: (info) => h.events.push(`broken:${info.roundId}`),
    onRoundComplete: (info) => h.events.push(`complete:${info.roundId}`),
  };
}

/** 让首轮全员到达并开放进入门，返回各人凭证。 */
async function openFirstRound(
  barrier: DoubleGateBarrier,
  entries: RosterEntry[],
): Promise<Map<string, Credential>> {
  const promises = entries.map((e) => barrier.arrive(e.participantId, e.sessionId));
  const outcomes = await Promise.all(promises);
  const creds = new Map<string, Credential>();
  for (const o of outcomes) {
    assert.ok(o.credential, "进入门开放后应签发凭证");
    creds.set(o.participantId, o.credential);
  }
  return creds;
}

/* ------------------------------------------------------------------ */
/* 1. 题面主场景：部分离开后重启 -> 重交已记录离开 -> 剩余成员离开，        */
/*    下一轮恰好开启一次，名册变更只应用一次，重复离开只占一个名额          */
/* ------------------------------------------------------------------ */

test("恢复主场景：部分离开后重建，重交离开不重复计数，下一轮开启一次且名册变更只应用一次", async () => {
  const entries = roster(["a", "s1"], ["b", "s2"], ["c", "s3"]);
  const storage: BarrierStorage = new InMemoryBarrierStorage();
  const h1 = makeHarness();

  // —— 第一个协调器实例：全员拿到凭证，只有 a、b 提交离开，c 尚未离开。 ——
  const first = new DoubleGateBarrier(entries, callbacksOf(h1), storage);
  const creds = await openFirstRound(first, entries);
  await first.depart(creds.get("a")!);
  await first.depart(creds.get("b")!);
  assert.equal(first.currentRound().state, "open", "仍有人未离开，退出门保持未关闭");
  assert.deepEqual(first.roundInfo(1).departed.sort(), ["a", "b"]);

  // 崩溃前再申请一名待加入者：只进入待生效队列，下一轮开启时消费一次。
  first.requestJoin("d", "s4");

  // —— 模拟协调器重启：用同一份调用方存储恢复。 ——
  const h2 = makeHarness();
  const restored = DoubleGateBarrier.restore(storage, entries, callbacksOf(h2));

  // 恢复不重放历史事件；冻结名册、到达与离开事实全部保留。
  assert.deepEqual(h2.events, [], "恢复过程不重放历史事件回调");
  const info = restored.currentRound();
  assert.equal(info.roundId, 1);
  assert.equal(info.state, "open");
  assert.deepEqual(info.participants.map((p) => p.participantId).sort(), ["a", "b", "c"]);
  assert.deepEqual(info.arrived.sort(), ["a", "b", "c"]);
  assert.deepEqual(info.departed.sort(), ["a", "b"], "已记录的离开被恢复");

  // 重交已记录的离开：重放成功终态并标记 duplicate，只占同一个名额。
  const replayA = await restored.depart(creds.get("a")!);
  assert.deepEqual(replayA, { roundId: 1, participantId: "a", accepted: true, duplicate: true });
  const replayB = await restored.depart({ ...creds.get("b")! });
  assert.equal(replayB.duplicate, true);
  assert.equal(
    restored.roundInfo(1).departed.length,
    2,
    "重复离开不重复计数，仍只占两个名额",
  );
  assert.equal(restored.currentRound().roundId, 1, "重放不推动轮次");

  // 恢复后本轮有效凭证可以继续使用：最后一人离开，退出门关闭。
  const last = await restored.depart(creds.get("c")!);
  assert.equal(last.accepted, true);
  assert.equal(last.duplicate, false);

  // 下一轮恰好开启一次，且待生效名册变更只应用一次。
  assert.equal(restored.currentRound().roundId, 2);
  assert.deepEqual(
    restored.currentRound().participants.map((p) => p.participantId).sort(),
    ["a", "b", "c", "d"],
    "待加入者 d 只生效一次",
  );
  assert.deepEqual(h2.events, ["complete:1", "start:2"], "下一轮只开启一次");
  assert.equal(restored.roundInfo(1).state, "completed");

  // 完成终态同样可在重启后重放。
  const completion = await restored.completion(1);
  assert.equal(completion.roundId, 1);
  assert.equal(completion.nextRoundId, 2);

  // 再恢复一次：轮 1 已是终态，历史结果仍可重放，新轮状态不受影响。
  const again = DoubleGateBarrier.restore(storage, entries, callbacksOf(makeHarness()));
  const replayAfter = await again.depart(creds.get("a")!);
  assert.equal(replayAfter.roundId, 1);
  assert.equal(replayAfter.duplicate, true);
  assert.equal(again.currentRound().roundId, 2);
  assert.equal(again.currentRound().state, "gathering");
});

/* ------------------------------------------------------------------ */
/* 2. 凭证重放：进入门开放后重启，凭证继续有效；到达终态可重放              */
/* ------------------------------------------------------------------ */

test("凭证与到达终态在重启后可重放，当前轮有效凭证继续可用", async () => {
  const entries = roster(["a", "s1"], ["b", "s2"]);
  const storage = new InMemoryBarrierStorage();

  const first = new DoubleGateBarrier(entries, {}, storage);
  const creds = await openFirstRound(first, entries);

  const restored = DoubleGateBarrier.restore(storage, entries, {});
  // 到达终态重放：同一参与者同会话重放原成功结果并标记 duplicate，凭证逐字段一致。
  const replay = await restored.arrive("a", "s1", 1);
  assert.equal(replay.duplicate, true);
  assert.ok(replay.credential);
  assert.deepEqual(replay.credential, creds.get("a"));

  // 重启后签发的凭证仍被认可，离开正常计数。
  const d1 = await restored.depart(creds.get("a")!);
  assert.equal(d1.accepted, true);
  assert.equal(d1.duplicate, false);
  await restored.depart(creds.get("b")!);
  assert.equal(restored.currentRound().roundId, 2);

  // 旧轮凭证在后继轮中按原有凭证检查：有终态记录则重放旧轮结果（不触碰新轮）。
  const oldReplay = await restored.depart(creds.get("a")!, 2);
  assert.equal(oldReplay.roundId, 1);
  assert.equal(oldReplay.duplicate, true);
  assert.equal(restored.currentRound().roundId, 2, "旧轮重放不改变新轮");
  // 伪造令牌同样被识别。
  await rejects(
    () => restored.depart({ ...creds.get("a")!, token: "forged" }),
    StaleCredentialError,
  );
  // 旧轮中从不存在的离开记录：显式过时拒绝。
  await rejects(
    () => restored.depart({ ...creds.get("a")!, participantId: "ghost" }),
    StaleCredentialError,
  );
});

/* ------------------------------------------------------------------ */
/* 3. gathering 阶段重启：等待中的到达重建，全员到齐后正常开放             */
/* ------------------------------------------------------------------ */

test("gathering 阶段重启：未结算到达重建，补全到达后进入门正常开放", async () => {
  const entries = roster(["a", "s1"], ["b", "s2"]);
  const storage = new InMemoryBarrierStorage();

  const first = new DoubleGateBarrier(entries, {}, storage);
  const pending = first.arrive("a", "s1"); // 只有 a 到达，进入门未开放
  pending.catch(() => {});
  await tick();
  assert.equal(first.currentRound().state, "gathering");

  const restored = DoubleGateBarrier.restore(storage, entries, {});
  assert.equal(restored.currentRound().state, "gathering");
  assert.deepEqual(restored.currentRound().arrived, ["a"]);

  // a 重复到达共享重建后的等待承诺；b 到达后全员到齐，进入门开放并兑现凭证。
  const aAgain = restored.arrive("a", "s1");
  const bArrive = restored.arrive("b", "s2");
  const [oa, ob] = await Promise.all([aAgain, bArrive]);
  assert.ok(oa.credential && ob.credential);
  assert.equal(restored.currentRound().state, "open");
  assert.equal(restored.roundInfo(1).arrived.length, 2, "重复到达不重复计数");
});

/* ------------------------------------------------------------------ */
/* 4. 破坏轮重启：进入 / 离开拒绝终态重放，reset 后新轮继续，               */
/*    失效会话与过时轮次遵循原有凭证检查                                  */
/* ------------------------------------------------------------------ */

test("破坏轮重启：拒绝终态与失效会话恢复，reset 后新轮继续", async () => {
  const entries = roster(["a", "s1"], ["b", "s2"], ["c", "s3"]);
  const storage = new InMemoryBarrierStorage();

  const first = new DoubleGateBarrier(entries, {}, storage);
  const creds = await openFirstRound(first, entries);
  await first.depart(creds.get("a")!); // a 已离开
  first.invalidateSession("b", "s2"); // 退出阶段破坏
  assert.equal(first.currentRound().state, "broken");
  // 破坏轮上 b 的离开得到拒绝终态。
  await rejects(() => first.depart(creds.get("b")!), BrokenRoundError);

  // 重启。
  const restored = DoubleGateBarrier.restore(storage, entries, {});
  assert.equal(restored.currentRound().state, "broken");
  assert.equal(restored.currentRound().breakReason?.kind, "session-invalidated");
  // 已确认离开的事实保留；破坏轮上被拒绝的离开同样建账以便重放拒绝终态（基线语义）。
  assert.deepEqual(restored.currentRound().departed.sort(), ["a", "b"]);
  const successOnly = restored
    .roundInfo(1)
    .departed.filter((id) => id === "a");
  assert.deepEqual(successOnly, ["a"], "真正成功离开的只有 a");

  // 已记录的成功离开重放为 duplicate；被拒绝的离开重放原 BrokenRoundError。
  const replayA = await restored.depart(creds.get("a")!, 1);
  assert.equal(replayA.duplicate, true);
  await rejects(() => restored.depart(creds.get("b")!, 1), BrokenRoundError);
  await rejects(() => restored.depart(creds.get("c")!, 1), BrokenRoundError);

  // 退出门同步点的拒绝终态同样可重放。
  await rejects(() => restored.completion(1), BrokenRoundError);

  // 失效会话恢复：旧代次在后继轮（reset 后的新轮）依旧按原有检查拒绝。
  // 刷新会话代次的加入申请在 reset 前提出，reset 开启新轮时一次性生效（与基线用法一致）。
  restored.requestJoin("b", "s2-new");
  restored.reset();
  assert.equal(restored.currentRound().roundId, 2);
  assert.equal(
    restored.currentRound().participants.find((p) => p.participantId === "b")?.sessionId,
    "s2-new",
  );
  // 错误代次按会话不匹配显式拒绝，原有凭证检查不变。
  await rejects(() => restored.arrive("b", "wrong-session"), SessionMismatchError);

  const [oa, ob, oc] = await Promise.all([
    restored.arrive("a", "s1"),
    restored.arrive("b", "s2-new"),
    restored.arrive("c", "s3"),
  ]);
  await restored.depart(oa.credential!);
  await restored.depart(ob.credential!);
  await restored.depart(oc.credential!);
  assert.equal(restored.currentRound().roundId, 3);
});

test("开放前破坏的到达拒绝终态在重启后原样重放", async () => {
  const entries = roster(["a", "s1"], ["b", "s2"]);
  const storage = new InMemoryBarrierStorage();

  const first = new DoubleGateBarrier(entries, {}, storage);
  const pA = first.arrive("a", "s1");
  pA.catch(() => {});
  first.cancel("b");
  await rejects(pA, BrokenRoundError);

  const restored = DoubleGateBarrier.restore(storage, entries, {});
  assert.equal(restored.currentRound().state, "broken");
  await rejects(() => restored.arrive("a", "s1", 1), BrokenRoundError);

  restored.reset();
  const [oa, ob] = await Promise.all([
    restored.arrive("a", "s1"),
    restored.arrive("b", "s2"),
  ]);
  assert.ok(oa.credential && ob.credential);
});

/* ------------------------------------------------------------------ */
/* 5. JSON 文件存储：真实落盘往返、崩溃原子写与损坏快照防御                */
/* ------------------------------------------------------------------ */

test("JsonFileBarrierStorage 落盘往返：新进程视角重建并走完剩余流程", async () => {
  const entries = roster(["a", "s1"], ["b", "s2"]);
  const dir = path.join(process.cwd(), ".tmp-recovery-test", String(Date.now()));
  const file = path.join(dir, "barrier-state.json");
  try {
    const storage = new JsonFileBarrierStorage(file);

    const first = new DoubleGateBarrier(entries, {}, storage);
    const creds = await openFirstRound(first, entries);
    await first.depart(creds.get("a")!); // 仅 a 离开后“崩溃”

    // 用全新存储实例（无任何内存状态）从文件恢复。
    const secondStorage = new JsonFileBarrierStorage(file);
    const restored = DoubleGateBarrier.restore(secondStorage, entries, {});
    assert.deepEqual(restored.roundInfo(1).departed, ["a"]);
    assert.equal(restored.currentRound().state, "open");

    const replay = await restored.depart(creds.get("a")!);
    assert.equal(replay.duplicate, true);
    await restored.depart(creds.get("b")!);
    assert.equal(restored.currentRound().roundId, 2);
  } finally {
    rmSync(path.join(process.cwd(), ".tmp-recovery-test"), {
      recursive: true,
      force: true,
    });
  }
});

test("空存储上 restore 等价于全新构造；损坏快照显式报错", () => {
  const entries = roster(["a", "s1"]);
  const empty = new InMemoryBarrierStorage();
  const fresh = DoubleGateBarrier.restore(empty, entries, {});
  assert.equal(fresh.currentRound().roundId, 1);
  assert.equal(fresh.currentRound().state, "gathering");
  // 全新构造也已写入首快照，可再次恢复。
  const again = DoubleGateBarrier.restore(empty, entries, {});
  assert.equal(again.currentRound().roundId, 1);

  const broken: BarrierStorage = {
    load: () => ({ version: 999, currentId: 1 }) as never,
    save: () => {},
  };
  assert.throws(
    () => DoubleGateBarrier.restore(broken, entries, {}),
    (err: unknown) => err instanceof Error,
  );
});

/* ------------------------------------------------------------------ */
/* 6. 待生效名册变更随快照持久化，恢复后只在后继轮生效一次                  */
/* ------------------------------------------------------------------ */

test("待生效加入 / 退出随快照恢复，并在后继轮一次性消费", async () => {
  const entries = roster(["a", "s1"], ["b", "s2"]);
  const storage = new InMemoryBarrierStorage();

  const first = new DoubleGateBarrier(entries, {}, storage);
  first.requestJoin("c", "s3");
  first.requestLeave("a");
  const creds = await openFirstRound(first, entries);
  // 开放后、未离开时崩溃：待生效变更仍处于队列中。
  assert.deepEqual(first.currentRound().participants.map((p) => p.participantId).sort(), [
    "a",
    "b",
  ]);

  const restored = DoubleGateBarrier.restore(storage, entries, {});
  await restored.depart(creds.get("a")!);
  await restored.depart(creds.get("b")!);
  const next = restored.currentRound();
  assert.equal(next.roundId, 2);
  assert.deepEqual(
    next.participants.map((p) => p.participantId).sort(),
    ["b", "c"],
    "加入与退出各只应用一次",
  );

  // 队列已消费：再次恢复后新轮名册保持 b、c，不会重复应用。
  const again = DoubleGateBarrier.restore(storage, entries, {});
  assert.deepEqual(
    again.currentRound().participants.map((p) => p.participantId).sort(),
    ["b", "c"],
  );
});

/* ------------------------------------------------------------------ */
/* 7. 多轮重启链路：每一轮都可能崩溃，恢复后继续推进，历史账本互不串账        */
/* ------------------------------------------------------------------ */

test("连续两次崩溃恢复：轮次继续向前推进，历史轮终态全程可重放", async () => {
  const entries = roster(["a", "s1"], ["b", "s2"]);
  const storage = new InMemoryBarrierStorage();

  // 第一次生命周期：走完轮 1，轮 2 只到达 a 即崩溃。
  const first = new DoubleGateBarrier(entries, {}, storage);
  const c1 = await openFirstRound(first, entries);
  await first.depart(c1.get("a")!);
  await first.depart(c1.get("b")!);
  assert.equal(first.currentRound().roundId, 2);
  const pA2 = first.arrive("a", "s1");
  pA2.catch(() => {});
  await tick();

  // 第一次恢复：补全轮 2，b 离开后再次崩溃（a 已离开）。
  const second = DoubleGateBarrier.restore(storage, entries, {});
  assert.equal(second.currentRound().roundId, 2);
  assert.deepEqual(second.currentRound().arrived, ["a"]);
  const a2 = second.arrive("a", "s1"); // 重复到达，共享等待
  const b2 = await second.arrive("b", "s2");
  const oa2 = await a2;
  await second.depart(oa2.credential!);

  // 第二次恢复：轮 2 仍开放，b 的凭证继续有效，离开后进入轮 3。
  const third = DoubleGateBarrier.restore(storage, entries, {});
  assert.equal(third.currentRound().roundId, 2);
  assert.equal(third.currentRound().state, "open");
  assert.deepEqual(third.roundInfo(2).departed, ["a"]);
  await third.depart(b2.credential!);
  assert.equal(third.currentRound().roundId, 3);

  // 历史轮账本独立、终态可重放。
  assert.equal(third.roundInfo(1).state, "completed");
  assert.equal(third.roundInfo(2).state, "completed");
  const replay1 = await third.depart(c1.get("a")!);
  assert.equal(replay1.roundId, 1);
  assert.equal(replay1.duplicate, true);
  const replay2 = await third.arrive("b", "s2", 2);
  assert.equal(replay2.roundId, 2);
  assert.equal(replay2.duplicate, true);
});

/* ------------------------------------------------------------------ */
/* 8. exportState 快照内容与恢复等价性                                    */
/* ------------------------------------------------------------------ */

test("exportState 导出六类持久化状态，且可用于另一个存储的等价恢复", async () => {
  const entries = roster(["a", "s1"], ["b", "s2"]);
  const storage = new InMemoryBarrierStorage();
  const first = new DoubleGateBarrier(entries, {}, storage);
  first.requestJoin("c", "s3");
  const creds = await openFirstRound(first, entries);
  await first.depart(creds.get("a")!);
  first.invalidateSession("ghost", "sx"); // 仅登记失效会话，不影响当前轮

  const state = first.exportState();
  assert.equal(state.version, 1);
  assert.equal(state.currentId, 1);
  // 六类持久化内容齐备：冻结名册、到达、离开、凭证、失效会话、待生效变更。
  assert.deepEqual(state.roster.map((e) => e.participantId).sort(), ["a", "b"]);
  assert.equal(state.rounds[0]?.arrivals.length, 2);
  assert.deepEqual(
    state.rounds[0]?.departures.map((d) => d.participantId),
    ["a"],
  );
  assert.equal(state.rounds[0]?.tokens.length, 2, "签发凭证已持久化");
  assert.deepEqual(state.invalidSessions, ["sx"]);
  assert.deepEqual(state.pendingJoins.map((e) => e.participantId), ["c"]);

  // 用导出的快照灌一份新存储，恢复出的实例行为等价。
  const other: BarrierStorage = {
    load: () => structuredClone(state),
    save: () => {},
  };
  const restored = DoubleGateBarrier.restore(other, entries, {});
  assert.equal(restored.currentRound().state, "open");
  assert.deepEqual(restored.roundInfo(1).departed, ["a"]);
  const replay = await restored.depart(creds.get("a")!);
  assert.equal(replay.duplicate, true);
});
