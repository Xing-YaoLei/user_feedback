import test from 'node:test';
import assert from 'node:assert/strict';
import { Decision, SharedDedup } from '../src/dedup.ts';
import { DedupWorker } from './helpers/driver.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 压力测试：真实 Worker 自由竞争（无暂停钩子），
 * 在 32 位回绕前后反复复用槽位，按 (会话, 扩展序号) 核对唯一接纳记录。
 */
test('压力：4 个 Worker 竞争回绕前后的序号并反复复用槽位', async (t) => {
  const W = 256;
  const dd = SharedDedup.create(W);
  const sid = dd.sessionId;
  const START = 0xfffffe00; // 高水位放在回绕点前 512 处
  dd.__testSetHighRel(BigInt(START));

  const COUNT = 20000; // 序号跨越 2^32 回绕，且 20000 >> W，槽位被反复复用
  const WORKERS = 4;
  const workers = Array.from({ length: WORKERS }, () => new DedupWorker(dd.sab));
  t.after(() => Promise.all(workers.map((w) => w.terminate())).then(() => undefined));
  await Promise.all(workers.map((w) => w.ready()));

  // 每条序号被两个不同 Worker 各呈现一次（重复注入），各自批次内按序
  const batches: Array<Array<{ sessionId: number; seq32: number }>> = workers.map(() => []);
  for (let i = 0; i < COUNT; i++) {
    const seq32 = (START + i) >>> 0;
    batches[i % WORKERS].push({ sessionId: sid, seq32 });
    batches[(i + 2) % WORKERS].push({ sessionId: sid, seq32 });
  }

  const allResults = await Promise.all(
    workers.map((w, k) =>
      w.batch(batches[k]).then((rs) => rs.map((r, j) => ({ ...r, seq32: batches[k][j].seq32 }))),
    ),
  );
  await Promise.all(workers.map((w) => w.terminate()));

  const presentations = allResults.flat();
  assert.equal(presentations.length, COUNT * 2);

  // 只允许 accept / duplicate / too-old（无歧义、无换代、远离 64 位界限）
  const accepts = new Map<bigint, number>(); // extSeq -> accept 次数
  const dupOf: bigint[] = [];
  const tooOlds: bigint[] = [];
  for (const p of presentations) {
    assert.ok(
      p.decision === Decision.Accept || p.decision === Decision.Duplicate || p.decision === Decision.TooOld,
      `unexpected decision ${p.decision} for seq32 ${p.seq32}`,
    );
    // 扩展序号必须与呈现的 32 位序号同余
    assert.equal(p.extSeq! % 0x100000000n, BigInt(p.seq32), `seq32 ${p.seq32}`);
    assert.ok(p.extSeq! >= BigInt(START) && p.extSeq! <= BigInt(START + COUNT));
    if (p.decision === Decision.Accept) {
      accepts.set(p.extSeq!, (accepts.get(p.extSeq!) ?? 0) + 1);
    } else if (p.decision === Decision.Duplicate) {
      dupOf.push(p.extSeq!);
    } else {
      tooOlds.push(p.extSeq!);
    }
  }

  // 核心不变量：每个扩展序号至多一次 accept（唯一接纳记录）
  for (const [ext, n] of accepts) {
    assert.equal(n, 1, `extSeq ${ext} accepted ${n} times`);
  }

  const maxAccepted = [...accepts.keys()].reduce((a, b) => (a > b ? a : b));
  // 序号确实跨过了 32 位回绕
  assert.ok(maxAccepted >= 0x100000000n, 'sequence must cross the 32-bit wrap');

  // duplicate 必须对应恰好一次 accept（可解释为某个串行顺序）
  for (const ext of dupOf) {
    assert.equal(accepts.get(ext), 1, `duplicate of ${ext} without exactly one accept`);
  }
  // too-old 必须确实落在最终窗口之外
  for (const ext of tooOlds) {
    assert.ok(ext <= maxAccepted - BigInt(W), `too-old ${ext} within final window`);
  }
  // 竞争确实发生：既有重复也有大量接纳
  assert.ok(dupOf.length > 0, 'expected duplicates from double presentation');
  assert.ok(accepts.size >= W, 'expected at least a full window of accepts');

  // 竞争结束后模块仍健康
  const r = dd.register(sid, (START + COUNT) >>> 0);
  assert.equal(r.decision, Decision.Accept);
});

test('压力：会话换代与并发登记交织，唯一接纳按 (会话, 扩展序号) 成立', async (t) => {
  const W = 128;
  const dd = SharedDedup.create(W);
  const WORKERS = 3;
  const workers = Array.from({ length: WORKERS }, () => new DedupWorker(dd.sab));
  t.after(() => Promise.all(workers.map((w) => w.terminate())).then(() => undefined));
  await Promise.all(workers.map((w) => w.ready()));

  // Worker 持续登记（实时会话 id）直到主线程叫停；
  // 主线程在登记过程中多次换代，换代必然落在登记期间。
  const running = workers.map((w, k) => w.run(k, WORKERS));
  for (let i = 0; i < 3; i++) {
    await sleep(15);
    dd.startNewSession();
  }
  await sleep(15);
  for (const w of workers) w.stopRun();
  const allResults = await Promise.all(running);
  await Promise.all(workers.map((w) => w.terminate()));

  const presentations = allResults.flat();
  assert.ok(presentations.length > WORKERS * 1000, 'workers should have registered many messages');

  const acceptKeys = new Set<string>();
  const invalidWithExt = new Set<string>(); // 认领后被判失效的 (sid:extSeq)
  const dupKeys: string[] = [];
  for (const r of presentations) {
    if (r.decision === Decision.Accept) {
      const key = `${r.sessionId}:${r.extSeq}`;
      assert.ok(!acceptKeys.has(key), `duplicate accept for ${key}`);
      acceptKeys.add(key);
    } else if (r.decision === Decision.Duplicate) {
      dupKeys.push(`${r.sessionId}:${r.extSeq}`);
    } else if (r.decision === Decision.SessionInvalid) {
      if (r.extSeq !== undefined) invalidWithExt.add(`${r.sessionId}:${r.extSeq}`);
    } else {
      // 序号总量远小于 2^31，不可能出现半圈歧义或 64 位界限
      assert.equal(r.decision, Decision.TooOld, `unexpected ${r.decision}`);
    }
  }
  // duplicate 必须对应同会话内的一次接纳事件：
  // 要么有 accept 返回；要么该次认领在会话换代中被判失效（槽位已记下该序号）。
  for (const key of dupKeys) {
    assert.ok(
      acceptKeys.has(key) || invalidWithExt.has(key),
      `duplicate ${key} without an accept event`,
    );
  }
  // 换代确实生效：新会话产生了接纳
  const sessionsWithAccepts = new Set([...acceptKeys].map((k) => k.split(':')[0]));
  assert.ok(sessionsWithAccepts.size >= 2, 'expected accepts in multiple sessions');
});
