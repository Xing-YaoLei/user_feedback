/**
 * 事件键稳定选路（keyed forwarding）专项测试。
 *
 * 拓扑（X 拥有目的地 `d`）：
 *
 *        A            X --A-- cost 1, A--S cost 1  ⇒ 等价最低代价 2
 *       / \           X --B-- cost 1, B--S cost 1  ⇒ 等价最低代价 2
 *      X   S          X --C-- cost 3, C--S cost 3  ⇒ 更高代价 6（备用）
 *       \ /
 *        B
 *        |
 *        C
 *
 * 两条等价最低代价路径（经由 A、经由 B）与一条成本更高的路径（经由 C）。
 * 事件键应稳定落在等价路径之一；C 只在 A、B 都不可用时才被动用。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Federation } from '../src/federation.ts';
import {
  pickKeyedCandidate,
  rendezvousPick,
  stableHash,
  type RankedCandidate,
} from '../src/path-utils.ts';
import type { Candidate } from '../src/types.ts';

const NODES = ['X', 'A', 'B', 'C', 'S'] as const;
const EDGES: ReadonlyArray<readonly [string, string, number]> = [
  ['X', 'A', 1],
  ['A', 'S', 1],
  ['X', 'B', 1],
  ['B', 'S', 1],
  ['X', 'C', 3],
  ['C', 'S', 3],
];

/** 构建两等险 + 一高代价拓扑；edges 顺序可反转以制造不同的公告先后次序 */
function build(order: 'forward' | 'reverse' = 'forward'): Federation {
  const fed = new Federation({ seed: 7 });
  for (const id of NODES) fed.addDomain(id);
  const seq = order === 'forward' ? EDGES : [...EDGES].reverse();
  for (const [a, b, c] of seq) fed.connect(a, b, c);
  fed.domain('X').addOwnedDestination('d');
  fed.runUntilIdle();
  return fed;
}

function tableOf(fed: Federation): Map<string, ReturnType<Federation['domain']>> {
  return new Map(fed.allDomains().map((d) => [d.id, d]));
}

/** 一组事件键 → 稳定选出的转发轨迹 */
function traceKeys(fed: Federation, keys: readonly string[], attempt: number): Map<string, string> {
  const table = tableOf(fed);
  const out = new Map<string, string>();
  for (const key of keys) {
    const r = fed.domain('S').forward('d', table, attempt, key);
    out.set(key, r.ok ? r.trace.join('->') : `FAIL@${r.breakDomain}:${r.reason}`);
  }
  return out;
}

const KEYS = Array.from({ length: 24 }, (_, i) => `event-${i}`);

function makeRanked(path: string[], cost: number): RankedCandidate {
  const cand: Candidate = {
    destination: 'd',
    learnedFrom: path[path.length - 1],
    source: { stableId: 'X', gen: 1 },
    path,
    version: 1,
    announcedCost: cost,
    linkCost: 0,
  };
  return { ...cand, fullPath: [...path, 'S'], totalCost: cost };
}

// ------------------------------------------------------------------ 纯函数

test('stableHash 稳定、与进程无关', () => {
  assert.equal(stableHash('abc'), stableHash('abc'));
  assert.notEqual(stableHash('abc'), stableHash('abd'));
  // 固定期望值：跨进程/跨平台必须一致（FNV-1a 32 位）
  assert.equal(stableHash(''), 0x811c9dc5);
  assert.equal(stableHash('a'), 0xe40c292c);
});

test('rendezvousPick 与枚举顺序无关，且对候选减少最小扰动', () => {
  const ids = ['X\u0000A\u0000S', 'X\u0000B\u0000S', 'X\u0000C\u0000S'];
  const ref = new Map<string, string | null>();
  for (let i = 0; i < 200; i++) ref.set(`k${i}`, rendezvousPick(`k${i}`, ids));

  // 打乱枚举顺序，结果完全一致
  for (let seed = 1; seed < 40; seed++) {
    const shuffled = [...ids];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = (seed * (i + 7)) % (i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    for (let i = 0; i < 200; i++) {
      assert.equal(rendezvousPick(`k${i}`, shuffled), ref.get(`k${i}`));
    }
  }

  // 移除一个候选：只有原本选中它的键改选
  const removed = ids[0];
  let moved = 0;
  for (let i = 0; i < 200; i++) {
    const before = ref.get(`k${i}`);
    const after = rendezvousPick(`k${i}`, ids.slice(1));
    if (before === removed) {
      moved += 1;
      assert.notEqual(after, removed);
    } else {
      assert.equal(after, before, '未选中被移除候选的键必须保持在原候选上');
    }
  }
  assert.ok(moved > 0, '应有键原先选中被移除的候选');
});

test('pickKeyedCandidate 只在最低总代价候选里选，高代价路径不参与', () => {
  const candidates = [
    makeRanked(['X', 'A'], 2),
    makeRanked(['X', 'B'], 2),
    makeRanked(['X', 'C'], 6),
  ];
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const picked = pickKeyedCandidate(`k${i}`, candidates)!;
    assert.equal(picked.totalCost, 2, '高代价候选不得被选中');
    seen.add(picked.fullPath.join('->'));
  }
  assert.deepEqual([...seen].sort(), ['X->A->S', 'X->B->S'], '两条等价路径都应被使用');

  // 空集合 → null
  assert.equal(pickKeyedCandidate('k', []), null);
});

// ------------------------------------------------------------------ 集成

test('同一事件键重复发布稳定走同一路径；不同键覆盖两条等价路径', () => {
  const fed = build();
  const table = tableOf(fed);
  for (const key of KEYS) {
    const first = fed.domain('S').forward('d', table, 0, key);
    const second = fed.domain('S').forward('d', table, 1, key);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    if (!first.ok || !second.ok) throw new Error('应有可用路径');
    assert.deepEqual([...second.trace], [...first.trace], `键 ${key} 必须稳定`);
    assert.equal(first.trace[first.trace.length - 1], 'X');
    assert.equal(new Set(first.trace).size, first.trace.length, '轨迹无环');
    assert.equal(first.trace.length, 3, '应为 S -> {A|B} -> X');
  }

  const used = new Set(
    [...traceKeys(fed, KEYS, 0).values()].map((t) => t),
  );
  assert.deepEqual([...used].sort(), ['S->A->X', 'S->B->X'], '两条等价路径均应被键使用');
  assert.ok(![...used].some((t) => t.includes('C')), '高代价路径在等价路径可用时不得动用');
});

test('候选公告先后次序改变时，同一组候选给出相同选路', () => {
  const normal = build('forward');
  const reversed = build('reverse');
  const a = traceKeys(normal, KEYS, 0);
  const b = traceKeys(reversed, KEYS, 0);
  for (const key of KEYS) {
    assert.equal(a.get(key), b.get(key), `键 ${key} 的选路必须与公告次序无关`);
  }
});

test('候选减少时仅原本走失效路径的键被重新分配', () => {
  const fed = build();
  const before = traceKeys(fed, KEYS, 0);
  const onA = KEYS.filter((k) => before.get(k) === 'S->A->X');
  const onB = KEYS.filter((k) => before.get(k) === 'S->B->X');
  assert.ok(onA.length > 0 && onB.length > 0, '应覆盖两条等价路径');

  // 断开 A-S：经由 A 的最低代价路径失效
  fed.bringDown('A', 'S');
  fed.runUntilIdle();
  const after = traceKeys(fed, KEYS, 1);

  for (const key of onB) {
    assert.equal(after.get(key), 'S->B->X', `原走 B 的键 ${key} 必须保留原轨迹`);
  }
  for (const key of onA) {
    assert.equal(after.get(key), 'S->B->X', `原走 A 的键 ${key} 必须重新分配到 B`);
  }
  assert.ok(![...after.values()].some((t) => t.includes('C')), '不应因减一而动用高代价路径');
  assert.equal(onA.length + onB.length, KEYS.length);
});

test('两条等价路径都失效时改用成本更高的路径，无路径时返回可定位断点', () => {
  const fed = build();
  const table = tableOf(fed);

  // 先断 A、再断 B，仅剩高代价 C
  fed.bringDown('A', 'S');
  fed.bringDown('B', 'S');
  fed.runUntilIdle();
  const r = fed.domain('S').forward('d', table, 2, KEYS[0]);
  assert.equal(r.ok, true);
  if (!r.ok) throw new Error('应改走高代价路径');
  assert.deepEqual([...r.trace], ['S', 'C', 'X']);
  // 此时所有键都只能走 C
  for (const t of traceKeys(fed, KEYS, 3).values()) {
    assert.equal(t, 'S->C->X');
  }

  // 再断 C：无任何可用路径
  fed.bringDown('C', 'S');
  fed.runUntilIdle();
  const broken = fed.domain('S').forward('d', table, 4, KEYS[0]);
  assert.equal(broken.ok, false);
  if (broken.ok) throw new Error('无路径时不应交付');
  assert.equal(broken.breakDomain, 'S', '断点应可定位到发起域');
  assert.equal(broken.reason, 'no-route');
  assert.equal(broken.expectedNext, null);
  assert.deepEqual([...broken.trace], ['S']);
});

test('沿选定路径逐跳校验：缺失的下一跳域产生可定位断点', () => {
  const fed = build();
  const chosen = fed.domain('S').keyedSelectedPath('d', KEYS[0]);
  assert.ok(chosen, '应有选定路径');
  // chosen 为 X -> ... -> S；S 的下一跳是 chosen[len-2]
  const next = chosen![chosen!.length - 2];

  // 从路由表移除该下一跳域：会话仍在（是邻居），但表中无对应路由器
  const table = tableOf(fed);
  table.delete(next);
  const r = fed.domain('S').forward('d', table, 5, KEYS[0]);
  assert.equal(r.ok, false);
  if (r.ok) throw new Error('缺失下一跳应中断');
  assert.equal(r.breakDomain, 'S');
  assert.equal(r.expectedNext, next);
  assert.equal(r.reason, 'not-a-neighbor');
  assert.deepEqual([...r.trace], ['S']);
});

test('事件键转发轨迹可按事件键分别提取', () => {
  const fed = build();
  traceKeys(fed, ['alpha', 'beta'], 0);
  const keyed = fed.trace.keyedForwardTraces('d');
  assert.equal(keyed.length, 2);
  for (const t of keyed) {
    assert.ok(t.eventKey === 'alpha' || t.eventKey === 'beta');
    assert.equal(t.trace[0], 'S');
    assert.equal(t.trace[t.trace.length - 1], 'X');
    assert.equal(new Set(t.trace).size, t.trace.length);
  }
  // 同一次转发在多个域上的 forward 事件合成一条（3 跳），而非拆成多条
  assert.ok(keyed.every((t) => t.trace.length === 3));
});
