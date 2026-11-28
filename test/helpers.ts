import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BridgeKernel,
  BridgeLinkAdapter,
  JsonFileStore,
  RecordingBus,
  SessionTopology,
  topicRid,
  type BridgeSession,
  type OriginalIdentity,
} from '../src/index.ts';

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `federated-bridge-${prefix}-`));
}

export function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function decode(payload: Uint8Array): string {
  return new TextDecoder().decode(payload);
}

export function eventIdentity(
  originCluster: string,
  topicStableId: string,
  offset: number,
): OriginalIdentity {
  return { originCluster, topicStableId, partition: 0, epoch: 1, offset };
}

export type ClusterName = 'A' | 'B' | 'C' | 'D' | 'E';
export const CLUSTER_ORDER: ClusterName[] = ['A', 'B', 'C', 'D', 'E'];

export interface DiamondClusters {
  A: BridgeKernel;
  B: BridgeKernel;
  C: BridgeKernel;
  D: BridgeKernel;
  E: BridgeKernel;
  dirs: string[];
  buses: Record<ClusterName, RecordingBus>;
  links: BridgeLinkAdapter[];
  /** 用同一批状态文件与全新总线/适配器重建整簇（模拟整簇进程重启）。 */
  restart(): DiamondClusters;
}

/**
 * 菱形 + 回边拓扑（一轮桥会话内固定）：
 *
 *        A/a.orders
 *        /         \
 *   ab /           \ ac
 *      v             v
 *  B/b.orders    C/c.orders
 *      \             /
 *   bd  \           / cd
 *        v         v
 *         D/d.orders
 *          /      \
 *     bd  /        \ de
 *   (回边->B)       v
 *               E/e.orders
 *
 * D 经 bd 回指 B/b.orders：该资源已在事件访问路径上 => 回环、停止该方向；
 * D 经 de 去往此前未访问的 E => 正常转发。
 * 映射上刻意让 B、C、D 都把来源主题显示成同一个名字 "unified-orders"，
 * 但各主题稳定 ID 不同（b.orders / c.orders / d.orders）。
 */
function buildSessions(): Record<ClusterName, BridgeSession[]> {
  return {
    A: [
      {
        bridgeId: 'ab', peerCluster: 'B',
        mappings: [{ incomingRid: topicRid('B', 'b.orders'), localTopicStableId: 'a.orders', localDisplayName: 'orders' }],
        adjacency: { 'a.orders': [topicRid('B', 'b.orders')] },
      },
      {
        bridgeId: 'ac', peerCluster: 'C',
        mappings: [{ incomingRid: topicRid('C', 'c.orders'), localTopicStableId: 'a.orders', localDisplayName: 'orders' }],
        adjacency: { 'a.orders': [topicRid('C', 'c.orders')] },
      },
    ],
    B: [
      {
        bridgeId: 'ab', peerCluster: 'A',
        mappings: [{ incomingRid: topicRid('A', 'a.orders'), localTopicStableId: 'b.orders', localDisplayName: 'unified-orders' }],
        adjacency: { 'b.orders': [topicRid('A', 'a.orders')] },
      },
      {
        bridgeId: 'bd', peerCluster: 'D',
        mappings: [{ incomingRid: topicRid('D', 'd.orders'), localTopicStableId: 'b.orders', localDisplayName: 'unified-orders' }],
        adjacency: { 'b.orders': [topicRid('D', 'd.orders')] },
      },
    ],
    C: [
      {
        bridgeId: 'ac', peerCluster: 'A',
        mappings: [{ incomingRid: topicRid('A', 'a.orders'), localTopicStableId: 'c.orders', localDisplayName: 'unified-orders' }],
        adjacency: { 'c.orders': [topicRid('A', 'a.orders')] },
      },
      {
        bridgeId: 'cd', peerCluster: 'D',
        mappings: [{ incomingRid: topicRid('D', 'd.orders'), localTopicStableId: 'c.orders', localDisplayName: 'unified-orders' }],
        adjacency: { 'c.orders': [topicRid('D', 'd.orders')] },
      },
    ],
    D: [
      {
        bridgeId: 'bd', peerCluster: 'B',
        mappings: [{ incomingRid: topicRid('B', 'b.orders'), localTopicStableId: 'd.orders', localDisplayName: 'unified-orders' }],
        adjacency: { 'd.orders': [topicRid('B', 'b.orders')] },
      },
      {
        bridgeId: 'cd', peerCluster: 'C',
        mappings: [{ incomingRid: topicRid('C', 'c.orders'), localTopicStableId: 'd.orders', localDisplayName: 'unified-orders' }],
        adjacency: { 'd.orders': [topicRid('C', 'c.orders')] },
      },
      {
        bridgeId: 'de', peerCluster: 'E',
        mappings: [{ incomingRid: topicRid('E', 'e.orders'), localTopicStableId: 'd.orders', localDisplayName: 'unified-orders' }],
        adjacency: { 'd.orders': [topicRid('E', 'e.orders')] },
      },
    ],
    E: [
      {
        bridgeId: 'de', peerCluster: 'D',
        mappings: [{ incomingRid: topicRid('D', 'd.orders'), localTopicStableId: 'e.orders', localDisplayName: 'unified-orders' }],
        adjacency: {},
      },
    ],
  };
}

/** 静态接线表：(归属, 本侧桥, 对端, 对端桥, 目标资源, 对端入站键)。 */
type WiringRow = [ClusterName, string, ClusterName, string, string, string];

function buildWiring(): WiringRow[] {
  return [
    ['A', 'ab', 'B', 'ab', topicRid('B', 'b.orders'), topicRid('A', 'a.orders')],
    ['A', 'ac', 'C', 'ac', topicRid('C', 'c.orders'), topicRid('A', 'a.orders')],
    ['B', 'ab', 'A', 'ab', topicRid('A', 'a.orders'), topicRid('B', 'b.orders')],
    ['B', 'bd', 'D', 'bd', topicRid('D', 'd.orders'), topicRid('B', 'b.orders')],
    ['C', 'ac', 'A', 'ac', topicRid('A', 'a.orders'), topicRid('C', 'c.orders')],
    ['C', 'cd', 'D', 'cd', topicRid('D', 'd.orders'), topicRid('C', 'c.orders')],
    ['D', 'bd', 'B', 'bd', topicRid('B', 'b.orders'), topicRid('D', 'd.orders')],
    ['D', 'cd', 'C', 'cd', topicRid('C', 'c.orders'), topicRid('D', 'd.orders')],
    ['D', 'de', 'E', 'de', topicRid('E', 'e.orders'), topicRid('D', 'd.orders')],
  ];
}

export function buildDiamond(): DiamondClusters {
  const dirs = CLUSTER_ORDER.map((c) => tempDir(c));
  const statePaths = dirs.map((d) => join(d, 'state.json'));
  const sessions = buildSessions();

  const assemble = (): { kernels: Record<ClusterName, BridgeKernel>; buses: Record<ClusterName, RecordingBus>; links: BridgeLinkAdapter[] } => {
    const buses = {} as Record<ClusterName, RecordingBus>;
    const kernels = {} as Record<ClusterName, BridgeKernel>;
    for (const c of CLUSTER_ORDER) {
      buses[c] = new RecordingBus();
      const idx = CLUSTER_ORDER.indexOf(c);
      kernels[c] = new BridgeKernel(
        c,
        new SessionTopology(c, sessions[c]),
        new JsonFileStore(statePaths[idx]),
        buses[c],
        [],
      );
    }
    const links: BridgeLinkAdapter[] = buildWiring().map(([owner, bridge, remote, remoteBridge, target, incoming]) => {
      const link = new BridgeLinkAdapter(bridge, kernels[remote], remoteBridge, target, incoming);
      kernels[owner].registerAdapter(link);
      return link;
    });
    return { kernels, buses, links };
  };

  const first = assemble();
  return {
    ...first.kernels,
    dirs,
    buses: first.buses,
    links: first.links,
    restart() {
      const next = assemble();
      return {
        ...next.kernels,
        dirs,
        buses: next.buses,
        links: next.links,
        restart: this.restart,
      };
    },
  };
}

/** 按 A -> B/C -> D -> E 的顺序逐跳驱动（回边在 D 处即被拦截）。 */
export function driveDiamond(k: DiamondClusters): void {
  k.A.driveForwarding();
  k.B.driveForwarding();
  k.C.driveForwarding();
  k.D.driveForwarding();
  k.E.driveForwarding();
}
