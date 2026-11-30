/**
 * 演示：两条等成本路径 + 一条更高成本路径上的事件键稳定转发。
 *
 *              A  (X-A=1, A-S=1 → 合计 2)
 *             / \
 *            X   S       两条严格等价最低代价路径：经 A、经 B
 *             \ /
 *              B  (X-B=1, B-S=1 → 合计 2)
 *
 *           另外 X-C=3, C-S=3 → 合计 6 的高成本旁路
 *
 * X 拥有目的地 d。对一组事件键记录转发轨迹；随后断开一条等成本路径（A-S），
 * 观察只有原本走 A 的键被重新分配，其余键保留原轨迹；两条等成本路径都
 * 失效时改走高成本路径；全部失效时返回可定位断点。
 *
 * 运行：
 *   node demo/keyed-forward-demo.ts
 */
import { Federation } from '../src/federation.ts';

const EDGES: ReadonlyArray<readonly [string, string, number]> = [
  ['X', 'A', 1],
  ['A', 'S', 1],
  ['X', 'B', 1],
  ['B', 'S', 1],
  ['X', 'C', 3],
  ['C', 'S', 3],
];

const NODES = ['X', 'A', 'B', 'C', 'S'];

function build(): Federation {
  const fed = new Federation({ seed: 2026 });
  for (const id of NODES) fed.addDomain(id);
  for (const [a, b, c] of EDGES) fed.connect(a, b, c);
  fed.domain('X').addOwnedDestination('d');
  fed.runUntilIdle();
  return fed;
}

const KEYS = Array.from({ length: 12 }, (_, i) => `order-${i}`);

function forwardAll(fed: Federation, attempt: number): Map<string, string> {
  const table = new Map(fed.allDomains().map((d) => [d.id, d]));
  const out = new Map<string, string>();
  for (const key of KEYS) {
    const r = fed.domain('S').forward('d', table, attempt, key);
    out.set(
      key,
      r.ok ? r.trace.join(' → ') : `✗ ${r.breakDomain} (${r.reason})`,
    );
  }
  return out;
}

function print(label: string, traces: Map<string, string>): void {
  console.log(`\n${label}`);
  for (const [key, trace] of traces) console.log(`  ${key.padEnd(9)} ${trace}`);
}

const fed = build();

console.log('候选（已接受且当前可用，按总代价排序）：');
for (const c of fed.domain('S').availableRankedCandidates('d')) {
  console.log(`  ${c.fullPath.join(' → ')}  cost=${c.totalCost}`);
}

const before = forwardAll(fed, 0);
print('① 初始：一组事件键的转发轨迹（两条等价路径各承载一部分键）', before);

// 断开一条等成本路径：A-S
fed.bringDown('A', 'S');
fed.runUntilIdle();
const afterA = forwardAll(fed, 1);
print('② 断开 A-S（仅一条等价路径失效）', afterA);

let kept = 0;
let moved = 0;
for (const key of KEYS) {
  const b = before.get(key)!;
  const a = afterA.get(key)!;
  if (b === a) kept += 1;
  else if (b === 'S → A → X') moved += 1;
  else console.log(`  ！ 键 ${key} 意外改变：${b} → ${a}`);
}
console.log(`\n统计：保留原轨迹 ${kept} 个键；原走失效路径而重分配 ${moved} 个键。`);

// 再断一条：只剩高成本路径
fed.bringDown('B', 'S');
fed.runUntilIdle();
const afterBoth = forwardAll(fed, 2);
print('③ 再断开 B-S（两条等价路径均失效，改走高成本 C）', afterBoth);

// 全部断开：可定位断点
fed.bringDown('C', 'S');
fed.runUntilIdle();
const none = forwardAll(fed, 3);
print('④ 断开 C-S（无任何可用路径）', none);
