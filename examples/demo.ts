/**
 * 演示：发送端先发 x 再发 y，接收端却先等 y 再等 x。
 *
 * FIFO 通道里 y 排在 x 之后，接收端只看队首（先是 x），永远等不到 y，
 * 不能把报文重排成一个“虚假的成功”。验证器必须报告死锁，并给出可逐步
 * 重放的最短轨迹。
 *
 * 运行：npm run demo
 */
import {
  replayTrace,
  verifyProtocol,
  type ProtocolModel,
} from '../src/index.ts';

// 通道容量为 2：A 可以连续发出 x、y，随后双方互相等待 —— 经典 FIFO 死锁。
const xyModel: ProtocolModel = {
  name: 'xy-order-mismatch',
  capacity: { AtoB: 2, BtoA: 2 },
  A: {
    id: 'A',
    states: ['a0', 'a1', 'a2'],
    initial: 'a0',
    finals: ['a2'],
    transitions: [
      { id: 'Ax', from: 'a0', to: 'a1', kind: 'send', message: 'x' },
      { id: 'Ay', from: 'a1', to: 'a2', kind: 'send', message: 'y' },
    ],
  },
  B: {
    id: 'B',
    states: ['b0', 'b1', 'b2'],
    initial: 'b0',
    finals: ['b2'],
    transitions: [
      // 接收顺序与发送顺序相反：先等 y，但 FIFO 队首只会是 x。
      { id: 'BwaitY', from: 'b0', to: 'b1', kind: 'recv', message: 'y' },
      { id: 'BwaitX', from: 'b1', to: 'b2', kind: 'recv', message: 'x' },
    ],
  },
};

const result = verifyProtocol(xyModel);

console.log(`模型: ${xyModel.name}`);
console.log(`判定: ${result.status}`);
console.log(`最短轨迹（转移 ID）: ${result.trace.join(' -> ') || '(空)'}`);
console.log(
  `统计: 访问 ${result.stats.visitedStates} 个组合状态，` +
  `扩展 ${result.stats.expandedStates} 个，入队 ${result.stats.enqueuedStates} 个`,
);

if (result.badState !== null) {
  console.log('坏状态:', JSON.stringify(result.badState, null, 2));
}

if (result.trace.length > 0) {
  console.log('\n逐步重放:');
  for (const step of replayTrace(xyModel, result.trace)) {
    const payload = step.message === undefined ? '' : `(${step.message})`;
    console.log(
      `  ${step.index + 1}. 机器 ${step.machine} 执行 ${step.transitionId} ` +
      `${step.kind}${payload}`,
    );
    console.log(
      `     队列 A→B=${JSON.stringify(step.after.AtoB)} ` +
      `B→A=${JSON.stringify(step.after.BtoA)}`,
    );
  }
}
