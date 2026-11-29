import test from 'node:test';
import assert from 'node:assert/strict';
import { Decision, SharedDedup } from '../src/dedup.ts';
import { DedupWorker } from './helpers/driver.ts';

// 交错/崩溃场景：全部使用真实 Worker + SharedArrayBuffer，
// 通过协议中间点的确定性暂停构造精确交错，不是单线程模拟。

test('交错：Worker 在高水位推进后暂停，恢复后重新核对得到 duplicate', async (t) => {
  const dd = SharedDedup.create(64);
  const sid = dd.sessionId;
  const w = new DedupWorker(dd.sab);
  t.after(() => w.terminate());
  await w.ready();

  w.arm('afterAdvanceHigh'); // 高水位已推进、槽位未认领时暂停
  const pw = w.register(sid, 5);
  await w.waitPaused();

  // 主线程抢先认领同一序号
  const rMain = dd.register(sid, 5);
  assert.equal(rMain.decision, Decision.Accept);
  assert.equal(rMain.extSeq, 5n);

  w.release();
  const rW = await pw;
  // 暂停的 Worker 恢复后重读槽位，发现已被接纳
  assert.equal(rW.decision, Decision.Duplicate);
  assert.equal(rW.extSeq, 5n);
  // 唯一接纳记录：只有主线程的 accept
  await w.terminate();
});

test('交错：Worker 回收槽位中途暂停，会话换代后恢复得到 session-invalid', async (t) => {
  const dd = SharedDedup.create(64);
  const sid1 = dd.sessionId;
  assert.equal(dd.register(sid1, 0).decision, Decision.Accept);
  const sid2 = dd.startNewSession();

  const w = new DedupWorker(dd.sab);
  t.after(() => w.terminate());
  await w.ready();
  w.arm('midRecycle'); // 已置 BUSY 独占槽位、尚未写回时暂停
  const pw = w.register(sid2, 0);
  await w.waitPaused();

  // 回收中途再换一次会话：换代不需要逐槽清理，BUSY 槽位不阻塞换代
  const sid3 = dd.startNewSession();
  w.release();

  const rW = await pw;
  assert.equal(rW.decision, Decision.SessionInvalid);
  assert.equal(rW.sessionId, sid2);

  // 旧会话（包括刚刚暂停的那个）都无权操作新会话
  assert.equal(dd.register(sid2, 0).decision, Decision.SessionInvalid);
  assert.equal(dd.register(sid1, 0).decision, Decision.SessionInvalid);
  // 新会话正常接纳，回收者留下的旧会话标记不造成污染
  const r = dd.register(sid3, 0);
  assert.equal(r.decision, Decision.Accept);
  assert.equal(r.extSeq, 0n);
  assert.equal(dd.register(sid3, 0).decision, Decision.Duplicate);
  await w.terminate();
});

test('交错：Worker 认领后核对前暂停，会话换代使迟到的 accept 失效', async (t) => {
  const dd = SharedDedup.create(64);
  const sid1 = dd.sessionId;
  const w = new DedupWorker(dd.sab);
  t.after(() => w.terminate());
  await w.ready();

  w.arm('beforeAcceptValidate'); // 槽位已认领、尚未核对会话时暂停
  const pw = w.register(sid1, 3);
  await w.waitPaused();

  const sid2 = dd.startNewSession();
  w.release();

  const rW = await pw;
  assert.equal(rW.decision, Decision.SessionInvalid);

  // 新会话对同一序号给出自己的首次接纳（去重事实已清空）
  const r = dd.register(sid2, 3);
  assert.equal(r.decision, Decision.Accept);
  assert.equal(r.extSeq, 3n);
  assert.equal(dd.register(sid2, 3).decision, Decision.Duplicate);
  await w.terminate();
});

test('崩溃：Worker 在更新中途被终止，共享窗保持一致且唯一接纳不变', async (t) => {
  const dd = SharedDedup.create(64);
  const sid = dd.sessionId;
  const w = new DedupWorker(dd.sab);
  t.after(() => w.terminate());
  await w.ready();

  w.arm('afterAdvanceHigh'); // 高水位已推进、槽位未认领：崩溃安全点
  const pw = w.register(sid, 10);
  await w.waitPaused();
  await w.terminate(); // 真实崩溃：Worker 在 register 中途消失

  // 崩溃的调用不会返回决定
  await assert.rejects(pw);

  // 高水位已被崩溃者推进，但槽位未认领：同一序号仍可被首次接纳，且只接纳一次
  const r = dd.register(sid, 10);
  assert.equal(r.decision, Decision.Accept);
  assert.equal(r.extSeq, 10n);
  assert.equal(dd.register(sid, 10).decision, Decision.Duplicate);

  // 模块整体健康：新 Worker 可附加并继续工作
  const w2 = new DedupWorker(dd.sab);
  t.after(() => w2.terminate());
  await w2.ready();
  const results = await w2.batch(
    Array.from({ length: 100 }, (_, i) => ({ sessionId: sid, seq32: 11 + i })),
  );
  for (const [i, r2] of results.entries()) {
    assert.equal(r2.decision, Decision.Accept, `seq ${11 + i}`);
    assert.equal(r2.extSeq, BigInt(11 + i));
  }
  await w2.terminate();
});

test('竞争：两个 Worker 并发登记同一序号，每轮恰好一个 accept', async (t) => {
  const dd = SharedDedup.create(32);
  const sid = dd.sessionId;
  const w1 = new DedupWorker(dd.sab);
  const w2 = new DedupWorker(dd.sab);
  t.after(() => Promise.all([w1.terminate(), w2.terminate()]).then(() => undefined));
  await Promise.all([w1.ready(), w2.ready()]);

  const ROUNDS = 1000;
  for (let round = 0; round < ROUNDS; round++) {
    const [r1, r2] = await Promise.all([w1.register(sid, round), w2.register(sid, round)]);
    const decisions = [r1.decision, r2.decision].sort();
    assert.deepEqual(
      decisions,
      [Decision.Accept, Decision.Duplicate].sort(),
      `round ${round}: ${r1.decision}/${r2.decision}`,
    );
    assert.equal(r1.extSeq, BigInt(round));
    assert.equal(r2.extSeq, BigInt(round));
  }
  await Promise.all([w1.terminate(), w2.terminate()]);
});
