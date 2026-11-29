import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Decision,
  SharedDedup,
  requiredByteLength,
} from '../src/dedup.ts';
import { DedupClient } from '../src/adapter.ts';

const HALF = 0x80000000;
const MAX_EXT = 0x7fffffffffffffffn;

test('配置校验：窗口宽度必须小于半个序号空间且存储由窗口约束', () => {
  assert.throws(() => SharedDedup.create(0), RangeError);
  assert.throws(() => SharedDedup.create(HALF), RangeError);
  assert.throws(() => SharedDedup.create(-3), RangeError);
  const dd = SharedDedup.create(100);
  assert.equal(dd.sab.byteLength, requiredByteLength(100));
  assert.equal(dd.sab.byteLength, 64 + 100 * 16);
  assert.equal(dd.windowWidth, 100);
  // attach 到未初始化的缓冲应当失败
  assert.throws(() => SharedDedup.attach(new SharedArrayBuffer(requiredByteLength(8))));
});

test('顺序接纳与重复：每个扩展序号最多 accept 一次', () => {
  const dd = SharedDedup.create(16);
  const sid = dd.sessionId;
  for (let i = 0; i < 100; i++) {
    const r = dd.register(sid, i);
    assert.equal(r.decision, Decision.Accept, `seq ${i}`);
    assert.equal(r.extSeq, BigInt(i));
    assert.equal(r.sessionId, sid);
  }
  for (let i = 84; i < 100; i++) {
    // 窗口 (99-16, 99] = (83, 99]，84..99 仍在窗内
    const r = dd.register(sid, i);
    assert.equal(r.decision, Decision.Duplicate, `dup ${i}`);
    assert.equal(r.extSeq, BigInt(i));
  }
});

test('窗口滑动：窗外旧值不再放行，窗内未接纳的旧序号仍可接纳', () => {
  const dd = SharedDedup.create(8);
  const sid = dd.sessionId;
  for (let i = 0; i < 8; i++) assert.equal(dd.register(sid, i).decision, Decision.Accept);
  // 跳过 8，接纳 9..15，最高进度到 15，窗口 (7, 15]
  for (let i = 9; i < 16; i++) assert.equal(dd.register(sid, i).decision, Decision.Accept);
  assert.equal(dd.register(sid, 7).decision, Decision.TooOld); // 7 <= 15-8
  assert.equal(dd.register(sid, 0).decision, Decision.TooOld);
  const r8 = dd.register(sid, 8); // 窗内但从未接纳
  assert.equal(r8.decision, Decision.Accept);
  assert.equal(r8.extSeq, 8n);
  assert.equal(dd.register(sid, 8).decision, Decision.Duplicate);
  assert.equal(dd.register(sid, 15).decision, Decision.Duplicate);
});

test('向前跳：小于半圈合法，窗口随之滑动', () => {
  const dd = SharedDedup.create(16);
  const sid = dd.sessionId;
  assert.equal(dd.register(sid, 0).decision, Decision.Accept);
  const r = dd.register(sid, 100); // delta = 100 < 2^31
  assert.equal(r.decision, Decision.Accept);
  assert.equal(r.extSeq, 100n);
  assert.equal(dd.register(sid, 50).decision, Decision.TooOld); // 50 <= 100-16
  assert.equal(dd.register(sid, 90).decision, Decision.Accept); // 窗内未接纳
  assert.equal(dd.register(sid, 84).decision, Decision.TooOld); // 84 <= 100-16
});

test('恰好半圈：ambiguous，不猜方向且不改变状态', () => {
  const dd = SharedDedup.create(16);
  const sid = dd.sessionId;
  assert.equal(dd.register(sid, 0).decision, Decision.Accept);
  const before = dd.__testState();
  const r1 = dd.register(sid, HALF); // delta 恰好 2^31
  assert.equal(r1.decision, Decision.Ambiguous);
  assert.equal(r1.extSeq, undefined);
  const r2 = dd.register(sid, HALF);
  assert.equal(r2.decision, Decision.Ambiguous); // 再来一次仍然歧义
  const after = dd.__testState();
  assert.equal(after.high, before.high, '歧义不得改变高水位');
  // 状态未变：后续正常序号按原进度接纳
  const r3 = dd.register(sid, 1);
  assert.equal(r3.decision, Decision.Accept);
  assert.equal(r3.extSeq, 1n);
  // 超过半圈被解释为向后：候选为负 → too-old
  assert.equal(dd.register(sid, HALF + 5).decision, Decision.TooOld);
  // 差一格不到半圈：合法向前巨跳
  const r4 = dd.register(sid, HALF - 1);
  assert.equal(r4.decision, Decision.Accept);
  assert.equal(r4.extSeq, BigInt(HALF - 1));
});

test('32 位回绕：扩展序号持续跨越回绕，回绕前后语义不变', () => {
  const dd = SharedDedup.create(16);
  const sid = dd.sessionId;
  assert.equal(dd.register(sid, 0).decision, Decision.Accept);
  dd.__testSetHighRel(0xfffffffen); // 合成：把最高进度放到回绕点前
  assert.equal(dd.register(sid, 0xfffffffe).decision, Decision.Accept);
  assert.equal(dd.register(sid, 0xffffffff).decision, Decision.Accept);
  const r0 = dd.register(sid, 0); // 回绕后的 0
  assert.equal(r0.decision, Decision.Accept);
  assert.equal(r0.extSeq, 0x100000000n);
  const r1 = dd.register(sid, 1);
  assert.equal(r1.decision, Decision.Accept);
  assert.equal(r1.extSeq, 0x100000001n);
  // 回绕前后的重复判定都正确
  assert.equal(dd.register(sid, 0xffffffff).decision, Decision.Duplicate);
  assert.equal(dd.register(sid, 0).decision, Decision.Duplicate);
  assert.equal(dd.register(sid, 0xfffffffe).decision, Decision.Duplicate);
  // 回绕点之前的旧值已在窗外
  assert.equal(dd.register(sid, 0xfffff000).decision, Decision.TooOld);
});

test('多次连续回绕：扩展序号单调增长且 mod 2^32 与呈现值一致', () => {
  const dd = SharedDedup.create(64);
  const sid = dd.sessionId;
  const step = 0x40000000; // 四分之一圈，合法向前
  let expected = 0n;
  assert.equal(dd.register(sid, 0).decision, Decision.Accept);
  for (let i = 0; i < 40; i++) {
    const state = dd.__testState();
    const low = Number(state.highRel & 0xffffffffn);
    const seq32 = (low + step) >>> 0;
    const r = dd.register(sid, seq32);
    expected += BigInt(step);
    assert.equal(r.decision, Decision.Accept, `iter ${i}`);
    assert.equal(r.extSeq, expected);
    assert.equal(r.extSeq! % 0x100000000n, BigInt(seq32));
  }
  // 40 次四分之一圈 = 10 整圈，扩展序号已多次跨越 32 位回绕
  assert.equal(dd.__testState().highRel, 40n * BigInt(step));
});

test('达到非负有符号 64 位界限前要求换会话', () => {
  const dd = SharedDedup.create(16);
  const sid = dd.sessionId;
  dd.__testSetHighRel(MAX_EXT - 2n);
  const low = Number((MAX_EXT - 2n) & 0xffffffffn);
  // 候选 = 2^63-2：仍可接纳（最后一个可用扩展序号）
  const r1 = dd.register(sid, (low + 1) >>> 0);
  assert.equal(r1.decision, Decision.Accept);
  assert.equal(r1.extSeq, MAX_EXT - 1n);
  // 候选 = 2^63-1：达到界限，要求换会话
  const r2 = dd.register(sid, (low + 2) >>> 0);
  assert.equal(r2.decision, Decision.NeedNewSession);
  assert.equal(r2.extSeq, MAX_EXT);
  // 再试仍然是 need-new-session，且状态未被破坏
  assert.equal(dd.register(sid, (low + 3) >>> 0).decision, Decision.NeedNewSession);
  assert.equal(dd.__testState().highRel, MAX_EXT - 1n);
});

test('会话换代：清空逻辑去重事实，旧会话调用无权操作新会话', () => {
  const dd = SharedDedup.create(8);
  const sid1 = dd.sessionId;
  for (const s of [5, 6, 7]) assert.equal(dd.register(sid1, s).decision, Decision.Accept);
  assert.equal(dd.register(sid1, 5).decision, Decision.Duplicate);

  const sid2 = dd.startNewSession();
  assert.notEqual(sid2, sid1);
  assert.equal(dd.sessionId, sid2);

  // 迟到旧会话调用一律 session-invalid
  assert.equal(dd.register(sid1, 5).decision, Decision.SessionInvalid);
  assert.equal(dd.register(sid1, 999).decision, Decision.SessionInvalid);

  // 新会话从扩展序号 0 开始，旧会话的去重事实不再生效
  const r = dd.register(sid2, 5);
  assert.equal(r.decision, Decision.Accept);
  assert.equal(r.extSeq, 5n);
  assert.equal(dd.register(sid2, 5).decision, Decision.Duplicate);
  const r0 = dd.register(sid2, 0);
  // 0 相对当前最高进度 5 是窗内旧值，但新会话从未接纳过 → 仍可接纳
  assert.equal(r0.decision, Decision.Accept);
  assert.equal(r0.extSeq, 0n);
});

test('调用方适配器：自动跟踪会话并在需要时换代', () => {
  const dd = SharedDedup.create(8);
  const client = new DedupClient(dd);
  assert.equal(client.submit(0).decision, Decision.Accept);
  assert.equal(client.submit(0).decision, Decision.Duplicate);
  assert.equal(client.submit(1).decision, Decision.Accept);

  // 他处换代：适配器采纳新会话并重报
  const sid2 = dd.startNewSession();
  const r = client.submit(7);
  assert.equal(r.decision, Decision.Accept);
  assert.equal(r.sessionId, sid2);
  assert.equal(client.sessionId, sid2);

  // 接近 64 位界限：适配器尝试换代，但全局序号空间已耗尽，如实地返回 need-new-session
  const dd2 = SharedDedup.create(8);
  const client2 = new DedupClient(dd2);
  dd2.__testSetHighRel(MAX_EXT - 1n); // base 为 0，high = 2^63-2
  const r2 = client2.submit(0); // 候选 = 2^63，越界 → 换代后全局空间仍不足
  assert.equal(r2.decision, Decision.NeedNewSession);
});
